'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { createTeachingCredentialRecovery, downloadTeachingImport, fetchTeachingCredentialRecovery, fetchTeachingCredentialRecoveryCandidates, retryTeachingCredentialRecovery, stopTeachingCredentialRecovery,
  type TeachingCredentialRecoveryCandidate, type TeachingCredentialRecoveryDetail, type TeachingCredentialRecoveryInput, type TeachingCredentialRecoveryMode, type TeachingCredentialRecoverySummary } from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { TableLoadingState } from './shared/table-loading-state';
import { localDateTime } from './teaching-display';
import { teachingErrorMessage } from './teaching-workspace-scope';
import styles from './teaching-import-credential-recovery-panel.module.css';
import lists from './teaching-lists.module.css';

const candidateColumns: readonly AdminDataColumn[] = [
  { id: 'selection', label: '选择', priority: 'primary', width: '7%', minWidth: '3.25rem' },
  { id: 'username', label: '学员', priority: 'primary', width: '26%', minWidth: '7rem', align: 'left' },
  { id: 'result', label: '领取状态', priority: 'primary', width: '22%', minWidth: '8rem', align: 'left' },
  { id: 'reason', label: '可恢复情况', priority: 'secondary', width: '45%', minWidth: '12rem', align: 'left' },
];
const recoveryColumns: readonly AdminDataColumn[] = [
  { id: 'selection', label: '领取', priority: 'primary', width: '6%', minWidth: '3rem' },
  { id: 'username', label: '学员', priority: 'primary', width: '20%', minWidth: '6rem', align: 'left' },
  { id: 'result', label: '凭据恢复', priority: 'primary', width: '18%', minWidth: '6rem', align: 'left' },
  { id: 'delivery', label: '交付状态与截止', priority: 'secondary', width: '40%', minWidth: '13rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '7.5rem', align: 'left' },
];
const stateLabels: Record<string, string> = { preparing: '等待核验', queued: '等待重设', pending: '待恢复', running: '正在重设', completed: '已完成', failed: '失败待处理', identity_unconfirmed: '目录结果待核验', superseded: '已停止', stopped: '已停止', needs_attention: '需处理' };
const deliveryLabels: Record<string, string> = { available: '待领取', claimed: '已领取', expired: '领取窗口已过期', unavailable: '暂无可领取凭据', other_recipient: '由指定接收人领取' };
function invalidRows(failure: unknown): string[] {
  const details = failure instanceof AdminApiError && failure.details && typeof failure.details === 'object' ? failure.details as Record<string, unknown> : null;
  return Array.isArray(details?.invalidRowIds) ? details.invalidRowIds.filter((value): value is string => typeof value === 'string') : [];
}

export function TeachingImportCredentialRecoveryPanel({ batchId, token, workspaceId, actorName, isPlatformAdmin = false, writable, tasks, recovery: loadedRecovery, recoveryId, lookupError, onBusyChange, onChanged, onTaskSelect, onOpenOperation, onRevoked }: {
  batchId: string; token: string; workspaceId: string; actorName: string; isPlatformAdmin?: boolean; writable: boolean;
  tasks: TeachingCredentialRecoverySummary[]; recovery: TeachingCredentialRecoveryDetail | null; recoveryId: string; lookupError: string | null;
  onBusyChange: (busy: boolean) => void; onChanged: () => void; onTaskSelect: (id: string) => void; onOpenOperation: (id: string) => void; onRevoked: () => void;
}) {
  const recovery = loadedRecovery?.id === recoveryId ? loadedRecovery : null;
  const liveRecoveryId = useRef(recoveryId); liveRecoveryId.current = recoveryId;
  const [draftRecoveryId, setDraftRecoveryId] = useState(recoveryId);
  const currentView = draftRecoveryId === recoveryId;
  const [expanded, setExpanded] = useState(Boolean(recoveryId));
  const [mode, setMode] = useState<TeachingCredentialRecoveryMode>('expired_unclaimed');
  const [candidates, setCandidates] = useState<TeachingCredentialRecoveryCandidate[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [deliverySelection, setDeliverySelection] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  const lastProgress = useRef<{ id: string; inProgress: boolean } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [impactConfirmed, setImpactConfirmed] = useState(false);
  const [claimConfirm, setClaimConfirm] = useState(false);
  const [taskAction, setTaskAction] = useState<'stop' | 'regenerate_material' | null>(null);
  const [taskImpactConfirmed, setTaskImpactConfirmed] = useState(false);
  const taskTargets = useRef<TeachingCredentialRecoveryDetail['items']>([]);
  const taskActionId = useRef<string | null>(null);
  const claimOperationIds = useRef<string[]>([]);
  const [unknownId, setUnknownId] = useState<string | null>(null);
  const submission = useRef<TeachingCredentialRecoveryInput | null>(null);
  const request = useRef<AbortController | null>(null);
  const base = resolveAdminApiBaseUrl();
  useEffect(() => () => { request.current?.abort(); submission.current = null; }, []);
  useEffect(() => { if (recoveryId) setExpanded(true); }, [recoveryId]);
  useEffect(() => {
    setDraftRecoveryId(recoveryId); setCandidates(null); setSelected([]); setDeliverySelection([]); setError(null); setCandidateError(null); setInvalid([]); setNotice(null);
    setConfirm(false); setImpactConfirmed(false); setClaimConfirm(false); setTaskAction(null); setTaskImpactConfirmed(false);
    frozenCandidates.current = []; claimOperationIds.current = []; taskActionId.current = null; taskTargets.current = [];
    if (unknownId !== recoveryId) { setUnknownId(null); submission.current = null; }
  }, [recoveryId]);
  useEffect(() => {
    if (!recovery) { setDeliverySelection([]); setClaimConfirm(false); setTaskAction(null); claimOperationIds.current = []; taskActionId.current = null; taskTargets.current = []; }
  }, [recovery?.id]);
  useEffect(() => { if (unknownId && recovery?.id === unknownId) { submission.current = null; setUnknownId(null); setSelected([]); } }, [unknownId, recovery?.id]);
  useEffect(() => {
    if (!expanded || unknownId || !currentView) return;
    const requestRecoveryId = recoveryId;
    const controller = new AbortController(); setLoading(true); setCandidateError(null); setCandidates(null); setSelected([]);
    void fetchTeachingCredentialRecoveryCandidates(base, token, batchId, mode, { workspaceId, page: 1, pageSize: 500, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) setCandidates(result.items);
    }).catch(failure => { if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) { if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) failed(failure); else setCandidateError(readableError(failure, '凭据范围暂时无法查询，请重试。')); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [base, token, batchId, workspaceId, mode, expanded, refresh, unknownId, recoveryId, currentView]);
  useEffect(() => {
    if (!recovery) return;
    const inProgress = recovery.summary.pending + recovery.summary.running > 0;
    if (lastProgress.current?.id === recovery.id && lastProgress.current.inProgress && !inProgress) invalidateCandidates();
    lastProgress.current = { id: recovery.id, inProgress };
  }, [recovery?.id, recovery?.summary.pending, recovery?.summary.running]);
  const visibleCandidates = currentView ? candidates : null;
  const currentSelection = currentView ? selected : [];
  const currentDeliverySelection = currentView && recovery ? deliverySelection : [];
  const selectedCandidates = (visibleCandidates ?? []).filter(row => currentSelection.includes(row.rowId));
  const frozenCandidates = useRef<TeachingCredentialRecoveryCandidate[]>([]);
  const ready = currentView ? recovery?.items.filter(row => row.credentialAvailable) ?? [] : [];
  const editable = writable && !busy && !unknownId && currentView;
  function readableError(failure: unknown, fallback = '凭据恢复结果待核验，请查询原恢复任务。') {
    return failure instanceof AdminApiError && failure.status < 500 ? teachingErrorMessage(failure.message, isPlatformAdmin) : fallback;
  }
  function failed(failure: unknown, message?: string) {
    if (failure instanceof AdminApiError && [401, 403].includes(failure.status)) { setCandidates(null); setSelected([]); setDeliverySelection([]); setConfirm(false); setClaimConfirm(false); submission.current = null; onRevoked(); }
    setInvalid(invalidRows(failure).map(id => candidates?.find(row => row.rowId === id)?.username || recovery?.items.find(row => row.rowId === id)?.username || id));
    setError(message || readableError(failure));
  }
  function invalidateCandidates() {
    setCandidates(null); setSelected([]); setConfirm(false); setImpactConfirmed(false); setRefresh(value => value + 1);
  }
  function beginConfirmation() {
    if (!selectedCandidates.length || !editable) return;
    frozenCandidates.current = selectedCandidates.map(row => ({ ...row })); setImpactConfirmed(false); setConfirm(true);
  }
  async function submitOriginal(lookupOnly = false) {
    if (busy || !writable || !currentView) return;
    if (!submission.current) {
      if (!impactConfirmed || !frozenCandidates.current.length) return;
      submission.current = { operationId: crypto.randomUUID(), mode, confirmPasswordReplacement: true,
        items: frozenCandidates.current.map(row => ({ rowId: row.rowId, sourceOperationId: row.sourceOperationId, expectedCredentialVersion: row.expectedCredentialVersion, expectedIdentityVersion: row.expectedIdentityVersion })) };
    }
    const original = submission.current;
    const requestRecoveryId = recoveryId;
    const controller = new AbortController(); request.current = controller; setBusy(true); onBusyChange(true); setError(null); setInvalid([]);
    try {
      const result = lookupOnly ? await fetchTeachingCredentialRecovery(base, token, batchId, original.operationId, { workspaceId, signal: controller.signal })
        : await createTeachingCredentialRecovery(base, token, batchId, original, { workspaceId, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (liveRecoveryId.current !== requestRecoveryId) { onChanged(); return; }
      submission.current = null; setUnknownId(null); invalidateCandidates(); setNotice('凭据恢复已受理，关闭页面后继续执行。'); onTaskSelect(result.id); onChanged();
    } catch (failure) {
      if (controller.signal.aborted || liveRecoveryId.current !== requestRecoveryId) return;
      failed(failure);
      try {
        const result = await fetchTeachingCredentialRecovery(base, token, batchId, original.operationId, { workspaceId, signal: controller.signal });
        if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) { submission.current = null; setUnknownId(null); invalidateCandidates(); onTaskSelect(result.id); onChanged(); return; }
      } catch (lookupFailure) {
        if (controller.signal.aborted) return;
        if (lookupFailure instanceof AdminApiError && [401, 403].includes(lookupFailure.status)) { failed(lookupFailure); return; }
      }
      if (invalidRows(failure).length) { submission.current = null; invalidateCandidates(); }
      else { setUnknownId(original.operationId); onTaskSelect(original.operationId); setConfirm(false); }
    } finally { if (!controller.signal.aborted) { setBusy(false); onBusyChange(false); } }
  }
  async function claim() {
    if (busy || !writable || !currentView || !recovery || recovery.id !== recoveryId || !claimOperationIds.current.length) return;
    const requestRecoveryId = recoveryId;
    const controller = new AbortController(); request.current = controller; setBusy(true); onBusyChange(true); setError(null); setInvalid([]);
    try {
      const blob = await downloadTeachingImport(base, token, batchId, claimOperationIds.current, { workspaceId, signal: controller.signal });
      if (controller.signal.aborted || liveRecoveryId.current !== requestRecoveryId) return;
      const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = '学员新凭据.xlsx'; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
      setNotice('新凭据文件已下载，请安全交付。');
    } catch (failure) { if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) failed(failure, invalidRows(failure).length ? readableError(failure) : '文件未能取得，请先刷新领取状态。若显示已领取，请选择“已领取，但未取得文件”重新生成新凭据。'); }
    finally { if (!controller.signal.aborted) { setBusy(false); onBusyChange(false); setClaimConfirm(false); setDeliverySelection([]); invalidateCandidates(); onChanged(); } }
  }
  async function retry() {
    if (!recovery || recovery.id !== recoveryId || !currentView || busy || !writable) return;
    const requestRecoveryId = recoveryId;
    const controller = new AbortController(); request.current = controller; setBusy(true); onBusyChange(true); setError(null);
    try { await retryTeachingCredentialRecovery(base, token, batchId, recovery.id, { workspaceId, signal: controller.signal }); if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) { setNotice('已请求继续原凭据恢复任务，请查看逐项结果。'); } }
    catch (failure) { if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) failed(failure); }
    finally { if (!controller.signal.aborted) { setBusy(false); onBusyChange(false); invalidateCandidates(); onChanged(); } }
  }
  function confirmTaskAction(action: 'stop' | 'regenerate_material') {
    if (!recovery || recovery.id !== recoveryId || !currentView || busy || !writable) return;
    taskTargets.current = recovery.items.filter(row => action === 'stop' ? row.allowedActions.stop : row.allowedActions.regenerateExpiredMaterial);
    if (!taskTargets.current.length) return;
    taskActionId.current = recovery.id; setTaskImpactConfirmed(false); setTaskAction(action);
  }
  async function runTaskAction() {
    if (!recovery || taskActionId.current !== recoveryId || recovery.id !== recoveryId || !currentView || busy || !writable || !taskAction || !taskImpactConfirmed) return;
    const requestRecoveryId = recoveryId;
    const controller = new AbortController(); request.current = controller; setBusy(true); onBusyChange(true); setError(null);
    try {
      if (taskAction === 'stop') await stopTeachingCredentialRecovery(base, token, batchId, taskActionId.current, { workspaceId, signal: controller.signal });
      else await retryTeachingCredentialRecovery(base, token, batchId, taskActionId.current, { workspaceId, regenerateExpiredMaterial: true, signal: controller.signal });
      if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) { setNotice(taskAction === 'stop' ? '停止请求已处理，请核对逐项状态。' : '已请求重新生成原恢复项材料并继续原任务。'); }
    } catch (failure) { if (!controller.signal.aborted && liveRecoveryId.current === requestRecoveryId) { failed(failure); } }
    finally { if (!controller.signal.aborted) { setBusy(false); onBusyChange(false); setTaskAction(null); invalidateCandidates(); onChanged(); } }
  }
  const namesForInvalid = currentView ? invalid : [];
  return <section aria-label="批次凭据恢复" className="mt-4 border-t border-border pt-1">
    <AdminActionNotice message={currentView ? notice : null} onDismiss={() => setNotice(null)} />
    <AdminWorkbenchControls title="凭据恢复" views={<span className="text-xs text-muted-foreground">{lookupError ? '恢复状态查询失败，请展开重新查询' : recovery ? `${stateLabels[recovery.status] || '待核验'} · 已恢复 ${recovery.summary.completed}/${recovery.summary.total} · 需处理 ${recovery.summary.failed + recovery.summary.unknown}` : '创建结果保留，凭据恢复单独执行'}</span>} actions={<Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起凭据恢复' : '展开凭据恢复'}</Button>} />
    {expanded ? <>
      <AdminWorkbenchControls filters={<Select value={mode} disabled={busy || Boolean(unknownId)} onValueChange={value => { setMode(value as TeachingCredentialRecoveryMode); setSelected([]); }}><SelectTrigger aria-label="凭据恢复范围" className="w-64"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="expired_unclaimed">未领取且领取窗口已过期</SelectItem><SelectItem value="delivery_lost">已领取，但未取得文件</SelectItem></SelectContent></Select>} actions={<><Button size="sm" variant="outline" disabled={loading || !editable} onClick={() => setSelected((visibleCandidates ?? []).filter(row => row.eligible).map(row => row.rowId))}>选择全部可恢复项</Button><Button size="sm" variant="outline" disabled={!editable || !currentSelection.length} onClick={() => setSelected([])}>清除选择</Button><Button size="sm" disabled={!editable || !currentSelection.length} onClick={beginConfirmation}>{mode === 'delivery_lost' ? '未取得文件，重新生成所选凭据' : '重新生成所选凭据'}（{currentSelection.length}）</Button></>} />
      <p className="my-2 text-xs text-muted-foreground">领取窗口过期只影响凭据领取。平台无法完整观察目录外部改密，恢复将替换当前密码并撤销会话，可能覆盖老师自填且已告知学员的密码。</p>
      {currentView && (error || candidateError || lookupError) ? <AdminNotice className="my-3" tone="error">{error || candidateError || lookupError}{namesForInvalid.length ? <p className="mt-2 break-words">以下学员状态已变化，请刷新后重新选择：{namesForInvalid.join('、')}</p> : null}<div className="mt-2"><Button size="sm" variant="outline" disabled={busy} onClick={() => { setRefresh(value => value + 1); onChanged(); }}>{lookupError ? '重新查询原恢复任务' : '刷新凭据状态'}</Button></div></AdminNotice> : null}
      {currentView && unknownId ? <AdminNotice className="my-3" tone="warning" actions={<><Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal(true)}>核验原恢复任务</Button>{submission.current ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void submitOriginal()}>重新发送原恢复请求</Button> : null}</>}>恢复提交结果尚未确认，保留原编号继续核验。<p className="mt-2 break-all font-mono text-xs">{unknownId}</p></AdminNotice> : null}
      <div className={`@container ${styles.candidates} ${lists.list}`}><AdminDataTable label="凭据恢复候选" columns={candidateColumns}>{(columns, visible) => loading ? <TableLoadingState columnCount={columns.length} rowCount={3} label="正在核验凭据恢复范围" /> : visibleCandidates?.length ? visibleCandidates.map(row => <TableRow key={row.rowId}>{columns.map(column => <AdminDataTableCell column={column} key={column.id} className="whitespace-normal wrap-anywhere">
        {column.id === 'selection' ? <Checkbox aria-label={`恢复${row.username}的凭据`} checked={currentSelection.includes(row.rowId)} disabled={!editable || !row.eligible} onCheckedChange={value => setSelected(current => value === true ? [...current, row.rowId] : current.filter(id => id !== row.rowId))} /> : null}
        {column.id === 'username' ? <span className="break-all">{row.username}</span> : null}
        {column.id === 'result' ? deliveryLabels[row.deliveryState] || '待核验' : null}
        {column.id === (visible.length < columns.length ? 'result' : 'reason') ? <span className="block">{row.reason || (row.eligible ? '可确认替换当前密码并交付新凭据。' : '当前不可恢复，请刷新核验。')}</span> : null}
      </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={columns} variant="empty" title="当前没有符合范围的可恢复凭据" description="已领取及平台已知改密的账号不进入默认选择。" />}</AdminDataTable></div>
      {tasks.length || recoveryId ? <>
        <AdminWorkbenchControls title="恢复进度" views={tasks.length ? <Select value={(recovery?.id ?? recoveryId) || tasks[0].id} disabled={busy} onValueChange={onTaskSelect}><SelectTrigger aria-label="凭据恢复任务" className="w-80"><SelectValue /></SelectTrigger><SelectContent>{tasks.map(task => <SelectItem value={task.id} key={task.id}>{localDateTime(task.createdAt)} · {task.summary.completed}/{task.summary.total} · {task.initiator?.name || '未知'}</SelectItem>)}</SelectContent></Select> : <span className="text-xs">正在核验原恢复编号</span>} actions={<><DropdownMenu><DropdownMenuTrigger asChild><Button size="sm" variant="outline" aria-label="更多凭据恢复操作" disabled={!writable || busy || !currentView || !recovery}>更多恢复操作</Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem disabled={!recovery?.allowedActions?.retry} onSelect={() => void retry()}>继续可恢复项</DropdownMenuItem><DropdownMenuItem disabled={!recovery?.allowedActions?.regenerateExpiredMaterial} onSelect={() => confirmTaskAction('regenerate_material')}>重新生成过期的待重设材料</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem disabled={!recovery?.allowedActions?.stop} onSelect={() => confirmTaskAction('stop')}>停止未开始恢复项</DropdownMenuItem></DropdownMenuContent></DropdownMenu><Button size="sm" variant="outline" disabled={!ready.length || busy} onClick={() => setDeliverySelection(ready.map(row => row.operationId))}>选择已完成可领取项</Button><Button size="sm" disabled={!writable || busy || !currentDeliverySelection.length} onClick={() => { claimOperationIds.current = [...currentDeliverySelection]; setClaimConfirm(true); }}>领取新凭据（{currentDeliverySelection.length}）</Button></>} />
        <div aria-label="凭据恢复摘要" className="my-2 flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono"><span>本次 {recovery?.summary.total ?? '—'} 人</span><span>待处理 {recovery?.summary.pending ?? '—'}</span><span>处理中 {recovery?.summary.running ?? '—'}</span><span>已恢复 {recovery?.summary.completed ?? '—'}</span><span>失败 {recovery?.summary.failed ?? '—'}</span><span>待核验 {recovery?.summary.unknown ?? '—'}</span><span>已停止 {recovery?.summary.stopped ?? '—'}</span><span className="font-sans">提交人 {recovery?.initiator?.name || '未知'}</span><span className="font-sans">接收人 {recovery ? recovery.recipient?.name || '按行接收人' : '待核验'}</span></div>
        <div className={`@container ${styles.results} ${lists.list}`}><AdminDataTable label="凭据恢复逐项结果" columns={recoveryColumns}>{(columns, visible) => recovery?.items.length ? recovery.items.map(row => <TableRow key={row.operationId}>{columns.map(column => <AdminDataTableCell column={column} key={column.id} className="whitespace-normal wrap-anywhere">
          {column.id === 'selection' ? <Checkbox aria-label={`领取${row.username}的新凭据`} checked={currentDeliverySelection.includes(row.operationId)} disabled={!writable || busy || !currentView || !row.credentialAvailable} onCheckedChange={value => setDeliverySelection(current => value === true ? [...current, row.operationId] : current.filter(id => id !== row.operationId))} /> : null}
          {column.id === 'username' ? row.username : null}
          {column.id === 'result' ? stateLabels[row.status] || '待核验' : null}
          {column.id === (visible.length < columns.length ? 'result' : 'delivery') ? <div className="grid gap-1"><span>{deliveryLabels[row.credentialState] || '暂无可领取凭据'}{row.credentialRecipient?.name ? ` · ${row.credentialRecipient.name}` : ''}</span>{row.expiresAt ? <span className="font-mono text-xs">领取截止 {localDateTime(row.expiresAt)}</span> : null}</div> : null}
          {column.id === 'actions' ? <Button size="sm" variant="outline" disabled={busy || !currentView} onClick={() => { if (currentView && recovery?.id === recoveryId) onOpenOperation(row.operationId); }}>原重设操作</Button> : null}
        </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={columns} variant="empty" title="正在核验原恢复任务" description="已受理任务关闭页面后继续执行，原创建记录保持。" />}</AdminDataTable></div>
      </> : null}
    </> : null}
    {currentView && confirm ? <AdminDialog open title="重新生成所选凭据" size="wide" pending={busy} onOpenChange={open => { if (!open) setConfirm(false); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>取消</Button><Button disabled={busy || !writable || !impactConfirmed} onClick={() => void submitOriginal()}>确认替换 {frozenCandidates.current.length} 人密码并生成新凭据</Button></>}>
      <div className="grid gap-3 text-sm"><p>本次准确目标共 {frozenCandidates.current.length} 人，新凭据接收人为{actorName}。</p><div className="max-h-48 overflow-auto border border-border p-3">{frozenCandidates.current.map(row => <p className="break-all" key={row.rowId}>{row.username}</p>)}</div><AdminNotice tone="warning">将替换当前密码并撤销会话，可能覆盖老师自填且已告知学员的密码。平台无法完整观察目录外部改密。</AdminNotice><label className="flex items-start gap-2"><Checkbox aria-label="确认替换密码并撤销会话" checked={impactConfirmed} disabled={busy} onCheckedChange={value => setImpactConfirmed(value === true)} /><span>我已核对准确名单和新凭据接收人，确认替换当前密码并撤销会话。</span></label><p className="text-xs text-muted-foreground">恢复持久受理后，关闭页面会继续执行。已完成的成功子集可立即领取，待核验项沿原重设操作继续。</p></div>
    </AdminDialog> : null}
    {currentView && recovery && taskAction && taskActionId.current === recoveryId ? <AdminDialog open title={taskAction === 'stop' ? '停止未开始恢复项' : '重新生成待重设材料'} size="wide" pending={busy} onOpenChange={open => { if (!open) setTaskAction(null); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setTaskAction(null)}>取消</Button><Button disabled={busy || !writable || !taskImpactConfirmed} onClick={() => void runTaskAction()}>{taskAction === 'stop' ? `确认停止 ${taskTargets.current.length} 个未开始恢复项` : `确认更新 ${taskTargets.current.length} 人材料并继续`}</Button></>}>
      <div className="grid gap-3 text-sm"><p>当前目标共 {taskTargets.current.length} 人{taskAction === 'regenerate_material' ? `，新凭据接收人为${actorName}` : ''}。</p><div className="max-h-48 overflow-auto border border-border p-3">{taskTargets.current.map(row => <p className="break-all" key={row.rowId}>{row.username}</p>)}</div>
      <AdminNotice tone="warning">{taskAction === 'stop' ? '只停止尚未开始重设或冻结账号的恢复意图。已经重设、正在执行或结果未知的原操作继续核验。' : '将为尚未向身份服务写入新密码的原恢复项重新生成材料，随后继续原任务时会替换当前密码并撤销会话，可能覆盖老师自填且已告知学员的密码。平台无法完整观察目录外部改密。'}</AdminNotice>
      <label className="flex items-start gap-2"><Checkbox aria-label="确认恢复任务处置影响" checked={taskImpactConfirmed} disabled={busy} onCheckedChange={value => setTaskImpactConfirmed(value === true)} /><span>我已核对准确目标和本次影响，确认{taskAction === 'stop' ? '停止尚未开始项' : '生成新材料并继续替换密码'}。</span></label></div>
    </AdminDialog> : null}
    {currentView && recovery && claimConfirm ? <AdminDialog open title="领取本次新凭据" pending={busy} onOpenChange={open => { if (!open) setClaimConfirm(false); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setClaimConfirm(false)}>取消</Button><Button disabled={busy || !writable} onClick={() => void claim()}>确认领取 {claimOperationIds.current.length} 人新凭据</Button></>}><p className="text-sm">本次只领取所选已完成项。请在各自真实截止前领取并安全交付。领取窗口到期不影响账号或已设置密码的有效性。若未取得文件，请使用“已领取，但未取得文件”范围重新生成新凭据。</p></AdminDialog> : null}
  </section>;
}
