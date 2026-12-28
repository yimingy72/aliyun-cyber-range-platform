'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { TeachingClassSelect } from './teaching-class-select';
import styles from './teaching-lists.module.css';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { rememberTeachingImport } from '@/lib/teaching-import-recovery';
import { teachingImportHref, teachingReturnPath } from '@/lib/platform-management-navigation';
import { confirmTeachingImport, fetchTeachingImport, hasTeachingPermission, previewSingleClassImport, type TeachingImportInput, type SingleClassImportPreview, type TeachingClass } from '@/lib/teaching-api';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { TableLoadingState } from './shared/table-loading-state';
import { ImportPagination } from './teaching-import-pagination';
import { localDateTime } from './teaching-display';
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
const outcomes = { create: ['可创建', 'success'], already_enrolled: ['已在本班', 'neutral'],
  pending: ['原开通待处理', 'warning'], review: ['待管理员核验', 'warning'], invalid: ['需修正', 'warning'] } as const;

export function TeachingImportScreen() {
  const context = useTeachingWorkspaceScope();
  const params = useSearchParams();
  const identity = JSON.stringify([context.session.sessionGeneration ?? 0, context.source, context.profile?.id, context.profile?.role, context.profile?.permissions, context.workspace?.id, context.workspace?.isReadOnly, context.canLoad]);
  return <TeachingImportContent key={`${identity}:${params.get('classId') ?? ''}`} context={context}
    fixedClassId={params.get('classId') ?? ''} returnTo={teachingReturnPath(params.get('returnTo'), 'learners')} />;
}

function TeachingImportContent({ context, fixedClassId, returnTo }: {
  context: ReturnType<typeof useTeachingWorkspaceScope>; fixedClassId: string; returnTo: string;
}) {
  const router = useAdminRouter();
  const { workspace, profile, canLoad, writableWorkspace, isPlatformAdmin } = context;
  const workspaceId = workspace?.id;
  const catalog = useTeachingClassCatalog(workspaceId, 'current', canLoad, false);
  const loadingCatalog = canLoad && !catalog.data && !catalog.error;
  const [selectedId, setSelectedId] = useState('');
  const [revision, setRevision] = useState(0);
  const [locked, setLocked] = useState(false);
  const catalogData = !loadingCatalog && !catalog.error && canLoad ? catalog.data : null;
  const classes = (catalogData ?? []).filter(row => writableWorkspace && row.cloudWorkspaceId === workspaceId
    && row.lifecycleVersion !== undefined && row.expiresAt && Date.parse(row.expiresAt) > Date.now()
    && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id)
    && hasTeachingPermission(profile, 'iam.user.create_learner', workspaceId, row.id));
  const target = classes.find(row => row.id === (fixedClassId || selectedId)) ?? null;
  const dirty = useRef(false);
  const setDirty = useCallback((value: boolean) => { dirty.current = value; }, []);
  const leave = useUnsavedChanges({ when: () => dirty.current, onClose: () => router.push(returnTo), title: '放弃当前导入预检' });
  const reload = () => { catalog.setData(null); setDirty(false); setRevision(value => value + 1); void catalog.reload(); };
  const catalogError = catalog.error ? teachingErrorMessage(catalog.error, isPlatformAdmin)
    : !canLoad ? isPlatformAdmin ? '请在工作台的「基础配置」完成账号配置。' : '账号尚未配置，请联系管理员。'
      : catalogData && !target && fixedClassId ? '目标班级已到期或当前无导入权限，请返回班级页面核验。'
        : catalogData && !classes.length ? '没有可导入的有效班级，请核验班级有效期与管理权限。' : null;

  return <div className="admin-screen"><section className="admin-workbench-surface">
    <AdminPageHeader title="导入学员" description="选择班级并上传名单，核对预检结果后导入。" action={<Button variant="outline" onClick={leave.close}>{/^\/admin\/teaching\/classes\//.test(returnTo) ? '返回班级' : '返回列表'}</Button>} />
    <AdminWorkbenchControls title="目标班级" views={<>{fixedClassId
      ? <span className="text-sm font-medium wrap-anywhere">{target?.name ?? (loadingCatalog ? <ContentActivity label="正在加载班级" /> : '班级不可用')}</span>
      : <TeachingClassSelect classes={classes} showCode={false} label="导入目标班级" placeholder="请选择班级" className="w-64"
          value={target?.id ?? ''} onValueChange={value => { setDirty(false); setSelectedId(value); }} disabled={locked || loadingCatalog || !classes.length || Boolean(catalog.error)} />}
      <span className="text-sm text-muted-foreground">到期时间 <span className="font-mono">{localDateTime(target?.expiresAt ?? null) || '—'}</span></span></>} />
    <TeachingImportForm key={`${JSON.stringify(target)}:${revision}`} context={context} target={target} catalogError={catalogError}
      loading={canLoad && loadingCatalog} onDirty={setDirty} onReload={reload} onLocked={setLocked} returnTo={returnTo} />
    {leave.confirmation}
  </section></div>;
}

function TeachingImportForm({ context, target, catalogError, loading, onDirty, onReload, onLocked, returnTo }: {
  context: ReturnType<typeof useTeachingWorkspaceScope>; target: TeachingClass | null; catalogError: string | null;
  loading: boolean; onDirty: (value: boolean) => void; onReload: () => void; onLocked: (value: boolean) => void; returnTo: string;
}) {
  const router = useAdminRouter();
  const [selected, setSelected] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const frozen = useRef<TeachingImportInput | null>(null);
  const [selectedFilename, setSelectedFilename] = useState('');
  const [file, setFile] = useState<{ filename: string; contentBase64: string } | null>(null);
  const [preview, setPreview] = useState<SingleClassImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [page, setPage] = useState(1);
  const input = useRef<HTMLInputElement>(null);
  const reader = useRef<FileReader | null>(null);
  const request = useRef<AbortController | null>(null);
  const fileVersion = useRef(0);
  const alive = useRef(true);
  const list = useRef<HTMLDivElement>(null);
  const { session, workspace, isCurrent, isPlatformAdmin } = context;
  const canImport = Boolean(target && session.token && !catalogError && !denied && !unconfirmed && !submitting);
  function abortFileRead() {
    const pendingReader = reader.current;
    reader.current = null;
    pendingReader?.abort();
  }
  useEffect(() => {
    alive.current = true;
    onDirty(false); onLocked(false);
    return () => { frozen.current = null; alive.current = false; abortFileRead(); request.current?.abort(); };
  }, [onDirty]);
  const active = (version: number) => alive.current && isCurrent() && fileVersion.current === version;
  const clear = () => {
    ++fileVersion.current;
    abortFileRead(); request.current?.abort(); request.current = null;
    setSelected([]); setConfirmed(false); frozen.current = null; setUnconfirmed(false); onLocked(false);
    setSelectedFilename(''); setFile(null); setPreview(null); setError(null); setReading(false); setBusy(false); setSubmitting(false); setPage(1); onDirty(false);
  };
  async function preflight() {
    if (!file || !target || !session.token || !canImport || busy || reading) return;
    const controller = new AbortController();
    const version = fileVersion.current;
    request.current = controller;
    setBusy(true); setPreview(null); setError(null); setPage(1);
    try {
      const result = await previewSingleClassImport(resolveAdminApiBaseUrl(), session.token, target.id, file,
        { workspaceId: workspace?.id, signal: controller.signal });
      if (!active(version) || controller.signal.aborted) return;
      setPreview(result); setSelected(result.rows.filter(row => row.action === 'create').map(row => row.lineNumber)); setConfirmed(false);
    } catch (failure) {
      if (!active(version) || controller.signal.aborted) return;
      if (failure instanceof AdminApiError && [401, 403, 404, 409].includes(failure.status)) {
        clear(); setDenied(true);
        if (input.current) input.current.value = '';
      }
      setError(failure instanceof Error ? teachingErrorMessage(failure.message, isPlatformAdmin) : '预检失败，请重试。');
    } finally {
      if (request.current === controller) request.current = null;
      if (active(version)) setBusy(false);
    }
  }
  async function submitOriginal(lookupOnly = false) {
    if (!target || !session.token || busy) return;
    if (!frozen.current) {
      if (!file || !preview || !selected.length || !confirmed) return;
      frozen.current = { operationId: createClientUuid(), expectedVersion: preview.class.lifecycleVersion, ...file,
        createLineNumbers: [...selected], skipLineNumbers: preview.rows.filter(row => !selected.includes(row.lineNumber)).map(row => row.lineNumber) };
    }
    const submission = frozen.current;
    const controller = new AbortController(); request.current = controller;
    const version = fileVersion.current;
    setBusy(true); setSubmitting(true); setError(null); onLocked(true);
    rememberTeachingImport(context.profile?.id ?? '', workspace?.id ?? '', { operationId: submission.operationId, classId: target.id });
    const rejected = (message: string) => {
      rememberTeachingImport(context.profile?.id ?? '', workspace?.id ?? '', { operationId: submission.operationId, classId: target.id }, false);
      frozen.current = null; setPreview(null); setSelected([]); setConfirmed(false); setUnconfirmed(false); onLocked(false);
      setError(teachingErrorMessage(message, isPlatformAdmin));
    };
    const receipt = (id: string, status: string) => {
      if (status === 'rejected') {
        rejected('原提交已拒绝，请重新预检。');
        return;
      }
      frozen.current = null; setFile(null); setPreview(null); onDirty(false);
      router.replace(teachingImportHref(id, returnTo, target.id));
    };
    try {
      const result = lookupOnly
        ? await fetchTeachingImport(resolveAdminApiBaseUrl(), session.token, submission.operationId, { workspaceId: workspace?.id, signal: controller.signal })
        : await confirmTeachingImport(resolveAdminApiBaseUrl(), session.token, target.id, submission, { workspaceId: workspace?.id, signal: controller.signal });
      if (active(version) && !controller.signal.aborted) receipt(result.id, result.confirmationState);
    } catch (failure) {
      if (!active(version) || controller.signal.aborted) return;
      if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) {
        clear(); setDenied(true); setError(teachingErrorMessage(failure.message, isPlatformAdmin)); return;
      }
      const details = failure instanceof AdminApiError && failure.details && typeof failure.details === 'object' ? failure.details as Record<string, unknown> : null;
      if (failure instanceof AdminApiError && details?.accepted === false && details.operationId === submission.operationId) {
        rejected(failure.message);
        return;
      }
      if (!lookupOnly) {
        try {
          const result = await fetchTeachingImport(resolveAdminApiBaseUrl(), session.token, submission.operationId, { workspaceId: workspace?.id, signal: controller.signal });
          if (active(version) && !controller.signal.aborted) { receipt(result.id, result.confirmationState); return; }
        } catch (lookupFailure) {
          if (!active(version) || controller.signal.aborted) return;
          if (lookupFailure instanceof AdminApiError && [401, 403].includes(lookupFailure.status)) { clear(); setDenied(true); setError(teachingErrorMessage(lookupFailure.message, isPlatformAdmin)); return; }
        }
      }
      setUnconfirmed(true);
      setError(teachingErrorMessage(failure instanceof Error ? failure.message : '提交结果尚未确认，请核验原批次。', isPlatformAdmin));
    } finally { if (request.current === controller) request.current = null; if (active(version)) { setBusy(false); setSubmitting(false); } }
  }
  const totalPages = Math.max(1, Math.ceil((preview?.rows.length ?? 0) / 25));
  const changePage = (next: number) => {
    setPage(Math.max(1, Math.min(totalPages, next)));
    list.current?.querySelector('[role="region"]')?.scrollTo({ top: 0 });
  };
  const visibleError = catalogError ?? error;
  const summary = preview?.summary;
  const notCreating = summary ? summary.total - summary.skip - selected.length : 0;
  const submissionSummary = summary?.total && summary.skip === summary.total ? `${summary.skip} 人已在本班，无需创建`
    : summary ? `${summary.skip ? `已在本班 ${summary.skip} 人，` : ''}将创建 ${selected.length} 人${notCreating ? `，其余 ${notCreating} 行本次不创建` : ''}`
      : '将创建 — 人，跳过 — 行';
  return <>
    <form className="my-3 flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); void preflight(); }}>
      <div className="grid min-w-0 max-w-md flex-[1_1_16rem] gap-1 text-sm">
        <span>导入文件</span>
        <div className="flex min-w-0 items-center gap-2">
          <Button type="button" variant="outline" disabled={!canImport} onClick={() => input.current?.click()}>选择文件</Button>
          <span className="block min-w-0 flex-1 truncate text-muted-foreground" title={selectedFilename || undefined}>{selectedFilename || '未选择文件'}</span>
        </div>
        <input className="hidden" ref={input} aria-label="导入学员文件" type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={!canImport} onChange={event => {
            const selected = event.target.files?.[0];
            clear();
            if (!selected) return;
            if (!/\.(xlsx|csv)$/i.test(selected.name) || selected.size > 1024 * 1024) {
              event.target.value = ''; setError('请选择不超过 1 MiB 的 XLSX 或 UTF-8 CSV 文件。'); return;
            }
            setSelectedFilename(selected.name);
            const version = fileVersion.current;
            const nextReader = new FileReader();
            reader.current = nextReader; setReading(true); onDirty(true);
            nextReader.onload = () => {
              if (reader.current === nextReader) reader.current = null;
              if (!active(version)) return;
              const result = String(nextReader.result ?? '');
              setFile({ filename: selected.name, contentBase64: result.slice(result.indexOf(',') + 1) });
              setReading(false);
            };
            nextReader.onerror = () => {
              if (reader.current === nextReader) reader.current = null;
              if (active(version)) { setReading(false); setError('文件读取失败，请重新选择文件。'); }
            };
            nextReader.readAsDataURL(selected);
          }} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="ghost"><a href="/templates/learner-import-v1.xlsx" download>下载模板</a></Button>
        <Button type="submit" disabled={!canImport || !file || reading || busy}>{reading ? '正在读取文件…' : busy && !submitting ? '正在预检…' : '预检导入'}</Button>
      </div>
    </form>
    <p className="mb-3 text-xs text-muted-foreground">支持 XLSX、UTF-8 CSV，最多 500 名、1 MiB。预检不创建账号、不预留用户名，创建时仍会复核。</p>
    <AdminWorkbenchControls title="预检结果" views={<span aria-label="预检摘要" className="text-sm font-mono">共 {summary?.total ?? '—'} 行 · 可创建 {summary?.create ?? '—'} · 已在本班 {summary?.skip ?? '—'} · 原开通待处理 {summary?.pending ?? '—'} · 待管理员核验 {summary?.review ?? '—'} · 需修正 {summary?.invalid ?? '—'}</span>}
      actions={summary?.pending && target ? <Button variant="outline" onClick={() => router.push(teachingImportHref(null, returnTo, target.id))}>查看导入记录</Button> : undefined} />
    <div ref={list}><AdminPaginatedList className={`admin-records-list ${styles.list}`} footer={<ImportPagination label="预检结果分页" page={page} total={!visibleError && !busy ? preview?.rows.length : undefined} pageSize={25} loading={loading || busy || reading} unknownLabel={!visibleError && !preview ? '尚未预检' : undefined} onPage={changePage} />}>
      <AdminDataTable label="学员导入预检" columns={columns}>
        {(tableColumns, visible) => loading || busy ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label={loading ? '正在加载班级' : submitting ? '正在确认提交' : '正在预检文件'} />
          : visibleError ? <AdminDataTableState columns={tableColumns} variant="error" title="预检未完成" description={`${visibleError}${unconfirmed && frozen.current ? ` 原提交编号 ${frozen.current.operationId}。提交结果尚未确认，请先核验原批次，关闭后仅保留原提交编号。` : ''}`} onRetry={unconfirmed || denied ? undefined : catalogError ? onReload : file ? () => void preflight() : undefined}
            action={denied ? <div className="grid justify-items-start gap-2"><span>班级或管理权限已变化，已清除当前文件与结果。</span><Button size="sm" variant="outline" onClick={onReload}>重新核验班级</Button></div> : unconfirmed && frozen.current ? <><Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal(true)}>核验原批次</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal()}>重新发送原请求</Button></> : undefined} />
          : preview?.rows.length ? preview.rows.slice((page - 1) * 25, page * 25).map(row => {
            const [label, tone] = outcomes[row.outcome ?? (row.action === 'create' ? 'create' : row.action === 'skip' ? 'already_enrolled' : 'invalid')];
            const compact = visible.length < tableColumns.length;
            const source = row.action !== 'create' ? null : row.passwordSource === 'custom' ? '自定义密码' : '待随机生成';
            const issues = row.issues.map(issue => issue.message).join('；');
            return <TableRow key={row.lineNumber}>
              {tableColumns.map(column => <AdminDataTableCell key={column.id} column={column} className={column.id === 'issues' ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}>
                {column.id === 'selection' ? <Checkbox aria-label={`新建第 ${row.lineNumber} 行`} disabled={busy || unconfirmed || row.action !== 'create'} checked={selected.includes(row.lineNumber)} onCheckedChange={value => { setConfirmed(false); setSelected(current => value === true ? [...current, row.lineNumber] : current.filter(line => line !== row.lineNumber)); }} /> : null}
                {column.id === 'lineNumber' ? <span className="font-mono">{row.lineNumber}</span> : null}
                {column.id === 'username' ? <div className="grid gap-1 whitespace-normal wrap-anywhere">
                  <span>{row.username || '—'}</span>
                  {compact && <span className="text-xs text-muted-foreground">第 {row.lineNumber} 行{source && ` · ${source}`}</span>}
                </div> : null}
                {column.id === 'passwordSource' ? source ?? '—' : null}
                {column.id === 'result' ? <><span className={`admin-pill admin-pill-${tone}`}>{label}</span>
                  {compact && issues && <span className="mt-1 block text-xs whitespace-normal wrap-anywhere">{issues}</span>}</> : null}
                {column.id === 'issues' ? issues || '—' : null}
              </AdminDataTableCell>)}
            </TableRow>;
          }) : <AdminDataTableState columns={tableColumns} variant="empty" title={preview ? '文件中没有学员数据' : '等待预检'} description={!target ? '请选择有权管理的有效班级。' : preview ? '请填写模板后重新选择文件。' : '选择填写好的模板，预检后在此核对逐行结果。'} />}
      </AdminDataTable>
    </AdminPaginatedList></div>
    <div className="mt-3 flex flex-wrap items-center justify-end gap-3 border-t border-border pt-3">
      <span className="me-auto text-sm font-medium" aria-label="确认导入摘要" aria-live="polite">{submissionSummary}</span>
      {!summary || summary.create > 0 ? <>
        <label className="flex items-center gap-2 text-sm"><Checkbox aria-label="确认创建与跳过名单" checked={confirmed} disabled={busy || !selected.length || unconfirmed} onCheckedChange={value => setConfirmed(value === true)} />已核对名单</label>
        <Button disabled={busy || !preview || !confirmed || !selected.length || !canImport} onClick={() => void submitOriginal()}>{submitting ? '正在提交…' : '确认创建学员'}</Button>
      </> : null}
    </div>
  </>;
}
