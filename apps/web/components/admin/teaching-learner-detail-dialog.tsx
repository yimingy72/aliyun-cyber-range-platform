'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { AdminProfile } from '@/lib/admin-types';
import { fetchTeachingLearner, hasTeachingPermission, removeClassLearner, restoreClassLearner, transferClassLearner,
  type ManagedLearner, type TeachingClass, type TeachingLearnerDetail, type TeachingLearnerAccountAction, type TeachingLearnerOperation } from '@/lib/teaching-api';
import { AccountPasswordRecord } from './account-password-record';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { learnerAccountState, learnerStateLabel, localDateTime } from './teaching-display';
import { teachingErrorMessage } from './teaching-workspace-scope';
import { TeachingLearnerAccountButtons, TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';

export function learnerBlockLabel(reason: string) {
  if (reason.startsWith('class_expired')) return '班级已到期';
  if (reason.startsWith('class_unassigned')) return '等待分班';
  if (reason.startsWith('teacher_manual_disabled:')) return '本班老师手工禁用';
  return ({ manual_disabled: '账号被手工禁用', external_disabled: '外部身份已停用', identity_sync_pending: '身份同步待完成', password_reset_pending: '密码更新待完成', account_delete_pending: '登录账号删除待完成', account_deleted: '登录账号已删除', legacy_review: '历史身份待核验', no_active_class: '等待分班' } as Record<string, string>)[reason] || '账号权限待核验';
}

function syncLabel(item: { state: string; errorCode: string | null }) {
  if (item.errorCode === 'external_disabled') return '外部身份停用，需管理员核验';
  if (item.errorCode === 'other_access_block' || item.errorCode === 'lifecycle_changed') return '仍有其他访问限制，请先处理对应原因';
  if (item.state === 'completed') return '身份同步已完成';
  if (item.state === 'superseded') return '已由新的变更取代';
  return item.errorCode ? '身份服务暂未确认，系统将自动重试' : '正在同步身份状态';
}

export function TeachingLearnerDetailDialog({ learner, classes, token, profile, workspaceId, writable, isPlatformAdmin, presentation = 'dialog', onOpenOperations, onClose, onChanged, onNotice }: {
  learner: ManagedLearner; classes: TeachingClass[]; token: string; profile: AdminProfile | null; workspaceId: string; writable: boolean; isPlatformAdmin: boolean;
  presentation?: 'dialog' | 'page'; onOpenOperations?: () => void; onClose: () => void; onChanged: () => void; onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  const base = resolveAdminApiBaseUrl();
  const [detail, setDetail] = useState<TeachingLearnerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [username, setUsername] = useState(learner.username);
  const [accountAction, setAccountAction] = useState<TeachingLearnerAccountAction | null>(null);
  const [deleteReceipt, setDeleteReceipt] = useState<TeachingLearnerOperation | null>(null);
  const [pending, setPending] = useState<'transfer' | 'remove' | 'restore' | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const load = useCallback(async () => {
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setError(null);
    try { const row = await fetchTeachingLearner(base, token, learner.id, { workspaceId, signal: controller.signal }); if (!controller.signal.aborted) { setDetail(row); setUsername(row.username); } }
    catch (failure) { if (!controller.signal.aborted) { if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) { setDetail(null); setPending(null); setTargetId(''); setUsername(''); } setError(teachingErrorMessage(failure instanceof Error ? failure.message : '学员详情加载失败，请重试。', isPlatformAdmin)); } }
  }, [base, token, learner.id, workspaceId, isPlatformAdmin]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => { active = false; request.current?.abort(); };
  }, [load]);
  const row = detail ?? learner;
  const isPage = presentation === 'page';
  const currentClass = row.classes.find(item => item.current !== false && !item.removedAt);
  const hasCurrentClass = Boolean(detail?.currentClassId || currentClass?.id);
  const sourceClass = classes.find(item => item.id === (detail ? detail.currentClassId : row.classes.find(item => item.current !== false && !item.removedAt)?.id));
  const canManageSource = writable && sourceClass && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, sourceClass.id);
  const targetClasses = classes.filter(item => item.id !== sourceClass?.id && item.cloudWorkspaceId === workspaceId && item.expiresAt && Date.parse(item.expiresAt) > Date.now()
    && item.lifecycleVersion !== undefined && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, item.id));
  const target = targetClasses.find(item => item.id === targetId);
  const canTransfer = Boolean(detail && canManageSource && sourceClass?.lifecycleVersion !== undefined && target && username.trim());
  const canRestore = Boolean(detail && !hasCurrentClass && target && username.trim() && writable);

  async function submit() {
    if (!pending || busy) return;
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setBusy(true); setError(null);
    try {
      if (pending === 'transfer' && canTransfer && sourceClass && target) await transferClassLearner(base, token, sourceClass.id, row.id, { targetClassId: target.id, username: username.trim(), expectedVersion: sourceClass.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion! }, { workspaceId, signal: controller.signal });
      else if (pending === 'remove' && canManageSource && sourceClass) await removeClassLearner(base, token, sourceClass.id, row.id, { workspaceId, signal: controller.signal });
      else if (pending === 'restore' && canRestore && target) await restoreClassLearner(base, token, target.id, row.id, { username: username.trim(), expectedVersion: target.lifecycleVersion }, { workspaceId, signal: controller.signal });
      else return;
      if (!controller.signal.aborted) { onChanged(); onNotice(pending === 'remove' ? '已移出班级，账号与历史记录保留。' : pending === 'restore' ? '已恢复班级关系，身份同步完成后可登录。' : '调班完成，学员身份和密码保持不变。'); onClose(); }
    } catch (failure) { if (!controller.signal.aborted) { setPending(null); if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) { setDetail(null); setTargetId(''); setUsername(''); } setError(teachingErrorMessage(failure instanceof Error ? failure.message : '操作失败，请重试。', isPlatformAdmin)); } }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const accountDialog = accountAction && detail ? <TeachingLearnerAccountDialog key={`${profile?.id}:${workspaceId}:${detail.id}:${accountAction}`} learner={detail} action={accountAction} actorId={profile?.id} token={token} workspaceId={workspaceId} isPlatformAdmin={isPlatformAdmin} onClose={() => { setAccountAction(null); if (deleteReceipt) setDetail(null); else void load(); }} onChanged={result => { onChanged(); onNotice(result.message, result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning'); if (result.type === 'learner_delete') setDeleteReceipt(result); }} onRevoked={() => { setDetail(null); setPending(null); setUsername(''); setTargetId(''); setError('账号管理范围已变化，请重新加载学员详情。'); }} /> : null;
  const content = <>
    <div className="grid gap-5">
      {error ? <AdminNotice tone="error" actions={<Button variant="outline" disabled={busy} onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : null}
      <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm"><dt className="text-muted-foreground">用户名</dt><dd>{row.username || '—'}</dd>{row.displayName && row.displayName !== row.username ? <><dt className="text-muted-foreground">显示名</dt><dd>{row.displayName}</dd></> : null}<dt className="text-muted-foreground">当前班级</dt><dd>{sourceClass?.name || currentClass?.name || (hasCurrentClass ? '班级资料暂不可用' : '待分班')}</dd><dt className="text-muted-foreground">到期时间</dt><dd className="font-mono text-xs">{localDateTime(detail?.expiresAt ?? sourceClass?.expiresAt ?? null) || '等待分班'}</dd><dt className="text-muted-foreground">账号状态</dt><dd><span className={`admin-pill admin-pill-${learnerAccountState(row) === 'active' ? 'success' : 'warning'}`}>{learnerStateLabel(row)}</span></dd></dl>
      {row.accessBlockReasons?.length ? <AdminNotice tone="warning"><div className="grid gap-1"><strong>当前访问受限</strong>{row.accessBlockReasons.map(reason => <span key={reason}>{learnerBlockLabel(reason)}</span>)}<span>班级延期仅解除班级到期原因，不会解除人工或外部停用。</span></div></AdminNotice> : null}
      {Array.isArray(row.sync) && row.sync.length ? <AdminNotice tone={row.syncSummary?.failed ? 'error' : 'info'}><div className="grid gap-1"><span>身份同步{row.syncSummary?.failed ? '存在失败' : row.syncSummary?.pending ? '处理中' : '已完成'}</span>{row.sync.slice(0, 3).map(item => <span className="text-xs" key={item.id}>{syncLabel(item)}</span>)}</div></AdminNotice> : row.sync && !Array.isArray(row.sync) ? <AdminNotice tone={row.sync.status === 'failed' ? 'error' : 'info'}>{row.sync.message || `身份同步：${row.sync.status}`}</AdminNotice> : null}
      {detail && !error && !accountAction ? <AccountPasswordRecord key={`${detail.id}:${detail.currentClassId ?? currentClass?.id ?? ''}:${detail.username}:${token}:${workspaceId}:${writable}`} kind="learner" id={detail.id} token={token} workspaceId={workspaceId} onDenied={failure => { setDetail(null); setError(teachingErrorMessage(failure.message, isPlatformAdmin)); }} /> : null}
      {detail && writable ? <section aria-label="学员账号管理" className="grid gap-3 border-t border-border pt-4"><h3 className="text-sm font-semibold">登录账号</h3><TeachingLearnerAccountButtons learner={detail} disabled={busy} onAction={setAccountAction} /></section> : null}
      <section aria-label="学员班级管理" className="grid gap-3 border-t border-border pt-4"><div><h3 className="text-sm font-semibold">{hasCurrentClass ? '调班' : '恢复班级关系'}</h3><p className="mt-1 text-xs text-muted-foreground">保留唯一账号、密码和历史记录；目标班级中的用户名必须唯一。</p></div><div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"><AdminFormField label="目标班级"><Select disabled={busy || !detail || !writable || !targetClasses.length} value={targetId} onValueChange={setTargetId}><SelectTrigger aria-label="调班目标班级"><SelectValue placeholder="请选择可管理的班级" /></SelectTrigger><SelectContent>{targetClasses.map(item => <SelectItem key={item.id} value={item.id}>{item.name}（{item.code}）</SelectItem>)}</SelectContent></Select></AdminFormField><AdminFormField htmlFor="transfer-username" label="目标班级用户名"><Input id="transfer-username" aria-label="目标班级用户名" disabled={busy || !detail || !writable} maxLength={64} value={username} onChange={event => setUsername(event.target.value)} /></AdminFormField><Button disabled={busy || !(hasCurrentClass ? canTransfer : canRestore)} onClick={() => setPending(hasCurrentClass ? 'transfer' : 'restore')}>{hasCurrentClass ? '预览调班' : '恢复到班级'}</Button></div>{target ? <p className="text-xs text-muted-foreground">目标班级有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span>。</p> : null}</section>
      <details className="border-t border-border pt-4"><summary className="cursor-pointer text-sm text-muted-foreground">账号标识</summary><p className="mt-2 break-all font-mono text-xs">{row.id}</p></details>
      {sourceClass ? <section className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4"><div><h3 className="text-sm font-semibold">移出当前班级</h3><p className="mt-1 text-xs text-muted-foreground">解除当前关系，保留账号与历史；学员将无法通过该班级登录。</p></div><Button variant="destructive" disabled={busy || !detail || !canManageSource} onClick={() => setPending('remove')}>移出班级</Button></section> : null}
    </div>
    <ConfirmActionDialog open={Boolean(pending)} title={pending === 'remove' ? '移出班级' : pending === 'restore' ? '恢复班级关系' : '确认调班'} description={pending === 'remove' ? `确认将“${row.displayName || row.username}”移出“${sourceClass?.name ?? ''}”？账号及历史记录保留，旧班级登录立即失效。` : `确认将“${row.displayName || row.username}”${pending === 'restore' ? '恢复到' : '调入'}“${target?.name ?? ''}”？目标用户名为“${username}”，身份与密码不变，历史班级记录保留。`} confirmLabel={pending === 'remove' ? '确认移出' : pending === 'restore' ? '确认恢复' : '确认调班'} pending={busy} onOpenChange={open => { if (!open) setPending(null); }} onConfirm={() => void submit()} />
  </>;
  if (isPage) return <><section className="admin-workbench-surface">
    <AdminPageHeader title={deleteReceipt ? deleteReceipt.accountDeletedAt ? '学员账号已删除' : '学员账号删除处理中' : detail ? row.username : '学员详情'} description="查看学员账号状态、所属班级和到期时间。" action={<>{onOpenOperations ? <Button variant="outline" disabled={busy || !detail && !deleteReceipt} onClick={onOpenOperations}>账号操作记录</Button> : null}<Button variant="outline" disabled={busy} onClick={onClose}>返回列表</Button></>} />
    <div className="mt-5">{deleteReceipt ? <AdminNotice tone={deleteReceipt.accountDeletedAt ? "success" : "warning"}>{deleteReceipt.message} 账号操作记录保留原请求及分项处理结果。</AdminNotice> : detail ? content : error ? <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : <ContentActivity label="正在加载学员详情" />}</div>
  </section>{accountDialog}</>;
  return <><AdminDialog open title={`学员详情 · ${row.username}`} size="wide" pending={busy} onOpenChange={open => { if (!open) onClose(); }} footer={<Button variant="outline" disabled={busy} onClick={onClose}>关闭</Button>}>{deleteReceipt ? <AdminNotice tone="warning">{deleteReceipt.message}</AdminNotice> : content}</AdminDialog>{accountDialog}</>;
}
