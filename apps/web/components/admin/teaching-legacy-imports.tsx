'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { fetchLegacyTeachingImport, fetchLegacyTeachingImports, fetchTeachingLearnerOperation, reconcileLegacyTeachingImport, type LegacyTeachingImportRow, type TeachingLearnerOperation } from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { ImportPagination } from './teaching-import-pagination';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';
import styles from './teaching-lists.module.css';

const columns: readonly AdminDataColumn[] = [
  { id: 'learner', label: '原学员 / 行号', priority: 'primary', width: '18%', minWidth: '7rem', align: 'left' },
  { id: 'class', label: '原班级', priority: 'secondary', width: '20%', minWidth: '8rem', align: 'left' },
  { id: 'result', label: '状态', priority: 'primary', width: '14%', minWidth: '6.5rem', align: 'left' },
  { id: 'message', label: '核验情况', priority: 'secondary', width: '30%', minWidth: '10rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '8.5rem', align: 'left' },
];
const statusLabels: Record<string, string> = { pending: '待核验', failed: '失败待核验', running: '处理中', identity_unconfirmed: '目录结果待核验', queued: '等待绑定', completed: '已完成' };

export function TeachingLegacyImports({ context, classId, page, onPage }: {
  context: ReturnType<typeof useTeachingWorkspaceScope>; classId: string; page: number; onPage: (value: number) => void;
}) {
  const { session, workspace, isPlatformAdmin, writableWorkspace } = context;
  const workspaceId = workspace?.id;
  const [loading, setLoading] = useState(true);
  const loader = useCallback(async (base: string, token: string, signal: AbortSignal) => {
    setLoading(true);
    try {
      const result = await fetchLegacyTeachingImports(base, token, { workspaceId, classId: classId || undefined, page, pageSize: 25, signal });
      if (!signal.aborted) setRevoked(false);
      return result;
    } catch (failure) {
      if (!signal.aborted) { request.current?.abort(); clearTarget(); setBusy(false); }
      throw failure;
    } finally { if (!signal.aborted) setLoading(false); }
  }, [workspaceId, classId, page]);
  const { data: loadedData, error, reload: reloadData } = useAdminData(loader, context.canLoad && isPlatformAdmin && Boolean(workspaceId));
  const [target, setTarget] = useState<LegacyTeachingImportRow | null>(null);
  const [subject, setSubject] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(null);
  const [revoked, setRevoked] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const data = !loading && !error && !revoked && !(actionError && !target) && context.canLoad && isPlatformAdmin && workspaceId ? loadedData : null;
  const reload = () => { setLoading(true); setActionError(null); clearTarget(); void reloadData(); };
  const base = resolveAdminApiBaseUrl();
  function clearTarget() { setTarget(null); setSubject(''); setConfirmed(false); setOperation(null); }
  function failed(failure: unknown) {
    const denied = failure instanceof AdminApiError && [401, 403, 404].includes(failure.status);
    if (denied) { setRevoked(true); clearTarget(); }
    setActionError(teachingErrorMessage(failure instanceof Error ? failure.message : '历史记录核验失败，请查询原记录。', isPlatformAdmin));
    return denied;
  }
  async function open(row: LegacyTeachingImportRow) {
    if (loading || !data || busy || !session.token || !workspaceId || revoked) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setActionError(null);
    try {
      const value = await fetchLegacyTeachingImport(base, session.token, row.batchId, row.operationKey, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) { setTarget(value); setSubject(value.externalSubject ?? ''); setConfirmed(false); }
    } catch (failure) { if (!controller.signal.aborted) failed(failure); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (!target?.allowedActions.reconcile || !target.issuer || !confirmed || !subject.trim() || busy || !writableWorkspace || !session.token || revoked) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setActionError(null);
    try {
      const result = await reconcileLegacyTeachingImport(base, session.token, target.batchId, target.operationKey,
        { expectedSnapshot: target.expectedSnapshot, subject: subject.trim(), issuer: target.issuer }, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) { setTarget(result); setConfirmed(false); setSubject(result.externalSubject ?? subject); setNotice('原身份核验已处理，请查看原操作的实际结果。'); void reloadData(); }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failed(failure)) return;
      try {
        const result = await fetchLegacyTeachingImport(base, session.token, target.batchId, target.operationKey, { workspaceId, signal: controller.signal });
        if (!controller.signal.aborted) { setTarget(result); setSubject(result.externalSubject ?? subject); setConfirmed(false); }
      } catch (lookupFailure) { if (!controller.signal.aborted) { clearTarget(); failed(lookupFailure); } }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function original(row: LegacyTeachingImportRow) {
    if (!row.operationId || !session.token || loading || busy || revoked) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setActionError(null);
    try { const value = await fetchTeachingLearnerOperation(base, session.token, row.operationId, { workspaceId, signal: controller.signal }); if (!controller.signal.aborted) { setOperation(value); setTarget(null); setSubject(''); } }
    catch (failure) { if (!controller.signal.aborted) failed(failure); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <>
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <p className="my-3 text-xs text-muted-foreground">历史未完成记录按原稳定身份核验。确认原 subject 与发行方后继续原记录，密码交付可从原学员重置密码处理。</p>
    <AdminPaginatedList className={`${styles.list} ${styles.results}`} footer={<ImportPagination label="历史导入分页" page={page} total={data?.total} pageSize={data?.pageSize ?? 25} loading={loading && context.canLoad && Boolean(workspaceId)} onPage={onPage} />}>
      <AdminDataTable label="历史导入待核验记录" columns={columns}>{(tableColumns, visible) => loading && context.canLoad && workspaceId ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载历史待核验记录" />
        : revoked || error || actionError && !target ? <AdminDataTableState columns={tableColumns} variant="error" title="历史记录无法读取" description={actionError || error || '权限或范围已变化，请返回重新核验。'} onRetry={reload} />
        : !context.canLoad || !workspaceId ? <AdminDataTableState columns={tableColumns} variant="empty" title="当前无法读取历史记录" description={isPlatformAdmin ? '请在工作台的「基础配置」核对账号配置。' : '请联系管理员核验账号配置。'} />
        : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载历史待核验记录" />
          : data.items.length ? data.items.map(row => <TableRow key={`${row.batchId}:${row.operationKey}`}>{tableColumns.map(column => <AdminDataTableCell column={column} key={column.id} className={column.id === 'message' ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}>
            {column.id === 'learner' ? <div className="grid gap-1 whitespace-normal wrap-anywhere"><span>{row.username}</span><span className="text-xs text-muted-foreground">原第 {row.lineNumber} 行</span></div> : null}
            {column.id === (visible.length < columns.length ? 'learner' : 'class') ? <div className="grid gap-1"><span className="block truncate" title={row.class?.name}>{row.class?.name ?? '原班级未知'}</span><span className="text-xs text-muted-foreground whitespace-normal wrap-anywhere">{row.class?.code}</span></div> : null}
            {column.id === 'result' ? <span className="admin-pill admin-pill-warning">{statusLabels[row.status] ?? '待专项核验'}</span> : null}
            {column.id === (visible.length < columns.length ? 'result' : 'message') ? <span className="block whitespace-normal wrap-anywhere">{row.blockedReason ?? (row.externalSubject ? '原身份编号已记录，待核对并继续。' : '须核验原身份编号。')}</span> : null}
            {column.id === 'actions' ? <div className="flex flex-wrap gap-1"><Button size="sm" variant="outline" disabled={busy} onClick={() => void open(row)}>核验记录</Button>{row.operationId ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void original(row)}>原操作</Button> : null}</div> : null}
          </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={tableColumns} variant="empty" title="暂无历史待核验记录" description="旧导入中尚未完成的原行会保留在这里。" />}</AdminDataTable>
    </AdminPaginatedList>
    {target ? <AdminDialog open title="核验历史导入身份" size="wide" pending={busy} onOpenChange={open => { if (!open) { setTarget(null); setSubject(''); setConfirmed(false); } }} footer={<><Button variant="outline" disabled={busy} onClick={() => { setTarget(null); setSubject(''); setConfirmed(false); }}>关闭</Button>{target.operationId ? <Button variant="outline" disabled={busy} onClick={() => void original(target)}>查看原操作</Button> : null}<Button disabled={busy || revoked || !writableWorkspace || !target.allowedActions.reconcile || !target.issuer || !subject.trim() || !confirmed} onClick={() => void submit()}>确认核验并继续原记录</Button></>}>
      <div className="grid gap-3 text-sm">{actionError ? <AdminNotice tone="error">{actionError}</AdminNotice> : null}{target.blockedReason ? <AdminNotice tone="warning">{target.blockedReason}</AdminNotice> : null}
        <p>{target.username} · {target.class ? `${target.class.name}（${target.class.code}）` : '原班级未知'}</p>
        <label className="grid gap-1">原身份编号（subject）<Input aria-label="历史原身份编号" className="font-mono" value={subject} maxLength={192} readOnly={Boolean(target.externalSubject)} disabled={busy || !target.allowedActions.reconcile} onChange={event => { setSubject(event.target.value); setConfirmed(false); }} /></label>
        <div className="grid gap-1"><span>身份发行方（issuer）</span><span className="break-all font-mono text-xs">{target.issuer || '原发行方未知'}</span></div>
        <label className="flex items-start gap-2"><Checkbox aria-label="确认历史原身份与发行方" checked={confirmed} disabled={busy || !target.allowedActions.reconcile} onCheckedChange={value => setConfirmed(value === true)} /><span>已核对原学员、原班级、原身份编号与发行方，确认继续原身份绑定。</span></label>
        <p className="text-xs text-muted-foreground">本次核验沿原身份完成平台绑定，保留原密码。缺少可证明的稳定身份时，请按记录原因做专项核验。</p>
      </div>
    </AdminDialog> : null}
    {operation && session.token && workspaceId ? <TeachingLearnerAccountDialog initialOperation={operation} token={session.token} workspaceId={workspaceId} actorId={context.profile?.id} isPlatformAdmin={isPlatformAdmin} onClose={() => { setOperation(null); void reload(); }} onChanged={() => reload()} onRevoked={() => { clearTarget(); setRevoked(true); setActionError('权限或范围已变化，请重新核验原记录。'); }} /> : null}
  </>;
}
