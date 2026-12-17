'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { CalendarClock, GraduationCap, KeyRound, ShieldCheck, User } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { TeachingClassSelect } from './teaching-class-select';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { AdminProfile } from '@/lib/admin-types';
import { fetchTeachingLearner, hasTeachingPermission, removeClassLearner, renameTeachingLearner, restoreClassLearner, transferClassLearner,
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

function hasSyncAnomaly(row: ManagedLearner) {
  if (row.syncSummary?.failed || row.syncSummary?.pending) return true;
  if (Array.isArray(row.sync)) return row.sync.some(item => item.state !== 'completed' || Boolean(item.errorCode));
  if (row.sync && !Array.isArray(row.sync)) return !['synced', 'completed'].includes(row.sync.status);
  return false;
}

function syncAnomalyMessage(row: ManagedLearner) {
  if (Array.isArray(row.sync)) {
    const failed = row.sync.find(item => item.errorCode || item.state === 'failed');
    if (failed) return `身份同步异常：${syncLabel(failed)}`;
    if (row.syncSummary?.pending || row.sync.some(item => item.state !== 'completed')) return '身份状态同步中，请稍候核对。';
    return null;
  }
  if (row.sync && !Array.isArray(row.sync) && !['synced', 'completed'].includes(row.sync.status)) {
    return row.sync.message || `身份同步：${row.sync.status}`;
  }
  if (row.syncSummary?.failed) return '身份同步存在失败，请在操作记录中查看。';
  if (row.syncSummary?.pending) return '身份状态同步中，请稍候核对。';
  return null;
}

export function canViewTeachingLearnerPassword(learner: ManagedLearner, profile: AdminProfile | null, workspaceId: string | undefined) {
  if (typeof learner.accountActions?.allowedActions.viewPassword === 'boolean') {
    return learner.accountActions.allowedActions.viewPassword;
  }
  const activeClassIds = learner.classes.filter(item => item.current !== false && !item.removedAt).map(item => item.id);
  if (learner.currentClassId && !activeClassIds.includes(learner.currentClassId)) activeClassIds.unshift(learner.currentClassId);
  if (!workspaceId) return false;
  if (activeClassIds.length) {
    return activeClassIds.some(classId => hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId, classId));
  }
  return hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId);
}

export function TeachingLearnerRenameDialog({
  learner,
  token,
  workspaceId,
  isPlatformAdmin,
  returnFocusId,
  onClose,
  onRenamed,
}: {
  learner: ManagedLearner;
  token: string;
  workspaceId: string;
  isPlatformAdmin: boolean;
  returnFocusId?: string;
  onClose: () => void;
  onRenamed: () => void | Promise<void>;
}) {
  const [displayName, setDisplayName] = useState(learner.displayName ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const trimmed = displayName.trim();
  const invalid = !trimmed || trimmed.length > 80;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || invalid) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      await renameTeachingLearner(resolveAdminApiBaseUrl(), token, learner.id, { displayName: trimmed }, {
        workspaceId,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        await onRenamed();
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '重命名失败，请重试。', isPlatformAdmin));
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <AdminDialog
      open
      size="compact"
      title="重命名"
      pending={busy}
      returnFocusId={returnFocusId}
      onOpenChange={open => { if (!open) onClose(); }}
      footer={
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" form="teaching-learner-rename-form" disabled={busy || invalid}>
            {busy ? '正在保存…' : '确认'}
          </Button>
        </>
      }
    >
      <form id="teaching-learner-rename-form" className="grid gap-3" onSubmit={event => void submit(event)}>
        <AdminFormField label="学员显示名" htmlFor="learner-display-name">
          <Input
            id="learner-display-name"
            required
            maxLength={80}
            disabled={busy}
            placeholder="请输入学员显示名"
            value={displayName}
            onChange={event => setDisplayName(event.currentTarget.value)}
          />
        </AdminFormField>
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      </form>
    </AdminDialog>
  );
}

export function TeachingLearnerSummaryDialog({ learner, classes, token, profile, workspaceId, isPlatformAdmin, returnFocusId, onOpenOperations, onClose }: {
  learner: ManagedLearner; classes: TeachingClass[]; token: string; profile: AdminProfile | null; workspaceId: string; isPlatformAdmin: boolean;
  returnFocusId?: string; onOpenOperations?: () => void; onClose: () => void;
}) {
  const base = resolveAdminApiBaseUrl();
  const [detail, setDetail] = useState<TeachingLearnerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const load = useCallback(async () => {
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setError(null);
    try {
      const row = await fetchTeachingLearner(base, token, learner.id, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) setDetail(row);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) setDetail(null);
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '学员详情加载失败，请重试。', isPlatformAdmin));
      }
    }
  }, [base, token, learner.id, workspaceId, isPlatformAdmin]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => { active = false; request.current?.abort(); };
  }, [load]);

  const row = detail ?? learner;
  const activeClasses = row.classes.filter(item => item.current !== false && !item.removedAt);
  const currentClass = activeClasses[0];
  const sourceClass = classes.find(item => item.id === (detail?.currentClassId ?? learner.currentClassId ?? currentClass?.id));
  const expiry = detail?.expiresAt ?? learner.expiresAt ?? sourceClass?.expiresAt ?? currentClass?.expiresAt ?? null;
  const canViewPassword = canViewTeachingLearnerPassword(row, profile, workspaceId);
  const syncText = hasSyncAnomaly(row) ? syncAnomalyMessage(row) : null;
  const syncFailed = Boolean(row.syncSummary?.failed || (!Array.isArray(row.sync) && row.sync?.status === 'failed') || (Array.isArray(row.sync) && row.sync.some(item => Boolean(item.errorCode) || item.state === 'failed')));
  const accountState = learnerAccountState(row);
  const avatarText = (row.displayName?.trim() || row.username?.trim() || '').slice(0, 1).toUpperCase();

  return <AdminDialog open size="standard" title="学员详情" returnFocusId={returnFocusId}
    onOpenChange={open => { if (!open) onClose(); }}
    footer={<>
      {onOpenOperations ? <Button type="button" variant="outline" onClick={onOpenOperations}>操作记录</Button> : null}
      <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
    </>}>
    <div className="grid min-w-0 grid-cols-1 gap-4 wrap-anywhere">
      {error ? <AdminNotice tone="error" actions={<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : null}

      <div className="flex items-center gap-3 rounded-[var(--radius)] border border-border bg-muted/35 px-3.5 py-3">
        <div
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-full border border-border bg-primary/10 text-sm font-semibold text-primary"
        >
          {avatarText || <User className="size-4" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{row.displayName || row.username || '—'}</div>
          <div className="truncate font-mono text-xs text-muted-foreground">{row.username || '—'}</div>
        </div>
        <span className={`admin-pill shrink-0 admin-pill-${accountState === 'active' ? 'success' : 'warning'}`}>{learnerStateLabel(row)}</span>
      </div>

      <dl className="grid grid-cols-1 gap-3 rounded-[var(--radius)] border border-border bg-card p-3.5 text-sm sm:grid-cols-2">
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">用户名</dt>
          <dd className="font-mono text-xs font-medium text-foreground">{row.username || '—'}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">显示名</dt>
          <dd className="text-sm text-foreground">{row.displayName || '未设置'}</dd>
        </div>
        <div className="grid gap-1.5 sm:col-span-2">
          <dt className="flex items-center gap-1 text-xs text-muted-foreground">
            <GraduationCap className="size-3.5" aria-hidden="true" />
            <span>所属班级</span>
          </dt>
          <dd className="flex flex-wrap gap-1.5">
            {activeClasses.length ? activeClasses.map(item => (
              <span
                key={item.id}
                className="inline-flex max-w-full items-center rounded-[var(--radius)] border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground"
                title={item.name}
              >
                <span className="truncate">{item.name}</span>
              </span>
            )) : (
              <span className="text-xs text-muted-foreground">待分班</span>
            )}
          </dd>
        </div>
        <div className="grid gap-1">
          <dt className="flex items-center gap-1 text-xs text-muted-foreground">
            <CalendarClock className="size-3.5" aria-hidden="true" />
            <span>到期时间</span>
          </dt>
          <dd className="font-mono text-xs text-foreground">{localDateTime(expiry) || '待分班'}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="flex items-center gap-1 text-xs text-muted-foreground">
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            <span>账号状态</span>
          </dt>
          <dd>
            <span className={`admin-pill admin-pill-${accountState === 'active' ? 'success' : 'warning'}`}>{learnerStateLabel(row)}</span>
          </dd>
        </div>
      </dl>

      {row.accessBlockReasons?.length ? <AdminNotice tone="warning">
        访问受限：{row.accessBlockReasons.map(learnerBlockLabel).join('、')}
      </AdminNotice> : null}
      {syncText ? <AdminNotice tone={syncFailed ? 'error' : 'info'}>{syncText}</AdminNotice> : null}

      {canViewPassword && !error ? (
        <div className="grid gap-2.5 rounded-[var(--radius)] border border-border bg-muted/20 p-3.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <KeyRound className="size-3.5" aria-hidden="true" />
            <span>登录凭据</span>
          </div>
          <AccountPasswordRecord
            key={`${row.id}:${row.currentClassId ?? currentClass?.id ?? ''}:${row.username}:${token}:${workspaceId}`}
            kind="learner"
            id={row.id}
            token={token}
            workspaceId={workspaceId}
            onDenied={failure => { setError(teachingErrorMessage(failure.message, isPlatformAdmin)); }}
          />
        </div>
      ) : null}
    </div>
  </AdminDialog>;
}

export function TeachingLearnerClassDialog({ learner, classes, classesLoading = false, classesError = null, onRetryClasses, token, profile, workspaceId, writable, isPlatformAdmin, returnFocusId, onClose, onChanged, onNotice }: {
  learner: ManagedLearner; classes: TeachingClass[]; classesLoading?: boolean; classesError?: string | null; onRetryClasses?: () => void; token: string; profile: AdminProfile | null; workspaceId: string; writable: boolean; isPlatformAdmin: boolean;
  returnFocusId?: string; onClose: () => void; onChanged: () => void | Promise<void>; onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  const base = resolveAdminApiBaseUrl();
  const [detail, setDetail] = useState<TeachingLearnerDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [username, setUsername] = useState(learner.username);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const load = useCallback(async () => {
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setError(null); setLoading(true);
    try {
      const row = await fetchTeachingLearner(base, token, learner.id, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) { setDetail(row); setUsername(row.username); }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) { setDetail(null); setTargetId(''); setUsername(''); }
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '学员信息加载失败，请重试。', isPlatformAdmin));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [base, token, learner.id, workspaceId, isPlatformAdmin]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => { active = false; request.current?.abort(); };
  }, [load]);

  const row = detail ?? learner;
  const activeIds = new Set(row.classes.filter(item => item.current !== false && !item.removedAt).map(item => item.id));
  const currentClass = row.classes.find(item => item.current !== false && !item.removedAt);
  const hasCurrentClass = Boolean(detail ? detail.currentClassId : (learner.currentClassId || currentClass?.id));
  const sourceClass = classes.find(item => item.id === (detail ? detail.currentClassId : (learner.currentClassId ?? currentClass?.id)));
  const canManageSource = writable && sourceClass && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, sourceClass.id);
  const targetClasses = classes.filter(item => !activeIds.has(item.id) && item.cloudWorkspaceId === workspaceId && item.expiresAt && Date.parse(item.expiresAt) > Date.now()
    && item.lifecycleVersion !== undefined && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, item.id));
  const target = targetClasses.find(item => item.id === targetId);
  const canSubmit = hasCurrentClass
    ? Boolean(detail && !classesLoading && !classesError && canManageSource && sourceClass?.lifecycleVersion !== undefined && target && username.trim())
    : Boolean(detail && !classesLoading && !classesError && !hasCurrentClass && target && username.trim() && writable);

  async function submit() {
    if (!canSubmit || busy || !target) return;
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setBusy(true); setError(null);
    try {
      if (hasCurrentClass && sourceClass) {
        await transferClassLearner(base, token, sourceClass.id, row.id, {
          targetClassId: target.id, username: username.trim(), expectedVersion: sourceClass.lifecycleVersion, targetExpectedVersion: target.lifecycleVersion!,
        }, { workspaceId, signal: controller.signal });
      } else {
        await restoreClassLearner(base, token, target.id, row.id, {
          username: username.trim(), expectedVersion: target.lifecycleVersion,
        }, { workspaceId, signal: controller.signal });
      }
      if (!controller.signal.aborted) {
        await onChanged();
        onNotice(hasCurrentClass ? '调班完成，学员身份和密码保持不变。' : '已恢复班级关系，身份同步完成后可登录。');
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) { setDetail(null); setTargetId(''); setUsername(''); }
        setError(teachingErrorMessage(failure instanceof Error ? failure.message : '操作失败，请重试。', isPlatformAdmin));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <AdminDialog open size="standard" title={hasCurrentClass ? '调班' : '恢复班级'} pending={busy} returnFocusId={returnFocusId}
    onOpenChange={open => { if (!open) onClose(); }}
    footer={<>
      <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="button" disabled={busy || loading || classesLoading || !canSubmit} onClick={() => void submit()}>
        {busy ? '处理中…' : hasCurrentClass ? '确认调班' : '确认恢复'}
      </Button>
    </>}>
    <div className="grid min-w-0 gap-4">
      {error ? <AdminNotice tone="error" actions={<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : null}
      {classesError ? <AdminNotice tone="error" actions={onRetryClasses ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRetryClasses}>重新加载班级</Button> : undefined}>{classesError}</AdminNotice> : null}
      <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">学员</dt><dd className="break-all font-medium">{row.username || '—'}</dd>
        {hasCurrentClass ? <><dt className="text-muted-foreground">当前班级</dt><dd>{sourceClass?.name || currentClass?.name || '班级资料暂不可用'}</dd></> : null}
      </dl>
      {(loading && !detail) || classesLoading ? <ContentActivity label="正在加载班级与学员信息" /> : <>
        <AdminFormField label="目标班级">
          <TeachingClassSelect label="目标班级" classes={targetClasses} value={targetId} onValueChange={setTargetId}
            placeholder={targetClasses.length ? '请选择目标班级' : '暂无可调入的有效班级'} disabled={busy || !detail || !writable || Boolean(classesError) || !targetClasses.length} />
        </AdminFormField>
        <AdminFormField htmlFor="learner-class-username" label="目标用户名">
          <Input id="learner-class-username" aria-label="目标用户名" disabled={busy || !detail || !writable} maxLength={64}
            value={username} onChange={event => setUsername(event.target.value)} />
        </AdminFormField>
        {target ? <p className="text-xs text-muted-foreground">目标班级有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span>。</p> : null}
      </>}
    </div>
  </AdminDialog>;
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
    <div className="grid min-w-0 grid-cols-1 gap-5 wrap-anywhere">
      {error ? <AdminNotice tone="error" actions={<Button variant="outline" disabled={busy} onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : null}
      <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm"><dt className="text-muted-foreground">用户名</dt><dd>{row.username || '—'}</dd>{row.displayName && row.displayName !== row.username ? <><dt className="text-muted-foreground">显示名</dt><dd>{row.displayName}</dd></> : null}<dt className="text-muted-foreground">当前班级</dt><dd>{sourceClass?.name || currentClass?.name || (hasCurrentClass ? '班级资料暂不可用' : '待分班')}</dd><dt className="text-muted-foreground">到期时间</dt><dd className="font-mono text-xs">{localDateTime(detail?.expiresAt ?? sourceClass?.expiresAt ?? null) || '等待分班'}</dd><dt className="text-muted-foreground">账号状态</dt><dd><span className={`admin-pill admin-pill-${learnerAccountState(row) === 'active' ? 'success' : 'warning'}`}>{learnerStateLabel(row)}</span></dd></dl>
      {row.accessBlockReasons?.length ? <AdminNotice tone="warning"><div className="grid gap-1"><strong>当前访问受限</strong>{row.accessBlockReasons.map(reason => <span key={reason}>{learnerBlockLabel(reason)}</span>)}<span>班级延期仅解除班级到期原因，不会解除人工或外部停用。</span></div></AdminNotice> : null}
      {Array.isArray(row.sync) && row.sync.length ? <AdminNotice tone={row.syncSummary?.failed ? 'error' : 'info'}><div className="grid gap-1"><span>身份同步{row.syncSummary?.failed ? '存在失败' : row.syncSummary?.pending ? '处理中' : '已完成'}</span>{row.sync.slice(0, 3).map(item => <span className="text-xs" key={item.id}>{syncLabel(item)}</span>)}</div></AdminNotice> : row.sync && !Array.isArray(row.sync) ? <AdminNotice tone={row.sync.status === 'failed' ? 'error' : 'info'}>{row.sync.message || `身份同步：${row.sync.status}`}</AdminNotice> : null}
      {detail && !error && !accountAction ? <AccountPasswordRecord key={`${detail.id}:${detail.currentClassId ?? currentClass?.id ?? ''}:${detail.username}:${token}:${workspaceId}:${writable}`} kind="learner" id={detail.id} token={token} workspaceId={workspaceId} onDenied={failure => { setDetail(null); setError(teachingErrorMessage(failure.message, isPlatformAdmin)); }} /> : null}
      {detail && writable ? <section aria-label="学员账号管理" className="grid gap-3 border-t border-border pt-4"><h3 className="text-sm font-semibold">登录账号</h3><TeachingLearnerAccountButtons learner={detail} disabled={busy} onAction={setAccountAction} /></section> : null}
      <section aria-label="学员班级管理" className="@container grid min-w-0 grid-cols-1 gap-3 border-t border-border pt-4">
        <div><h3 className="text-sm font-semibold">{hasCurrentClass ? '调班' : '恢复班级关系'}</h3><p className="mt-1 text-xs text-muted-foreground">保留唯一账号、密码和历史记录；目标班级中的用户名必须唯一。</p></div>
        <div className="grid grid-cols-1 items-end gap-3 @min-[36rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto]">
          <AdminFormField label="目标班级">
            <TeachingClassSelect label="调班目标班级" classes={targetClasses} value={targetId} onValueChange={setTargetId}
              placeholder="请选择可管理的班级" disabled={busy || !detail || !writable || !targetClasses.length} />
          </AdminFormField>
          <AdminFormField htmlFor="transfer-username" label="目标班级用户名"><Input id="transfer-username" aria-label="目标班级用户名" disabled={busy || !detail || !writable} maxLength={64} value={username} onChange={event => setUsername(event.target.value)} /></AdminFormField>
          <Button disabled={busy || !(hasCurrentClass ? canTransfer : canRestore)} onClick={() => setPending(hasCurrentClass ? 'transfer' : 'restore')}>{hasCurrentClass ? '预览调班' : '恢复到班级'}</Button>
        </div>
        {target ? <p className="text-xs text-muted-foreground">目标班级有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span>。</p> : null}
      </section>
      <details className="border-t border-border pt-4"><summary className="cursor-pointer text-sm text-muted-foreground">账号标识</summary><p className="mt-2 break-all font-mono text-xs">{row.id}</p></details>
      {sourceClass ? <section className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4"><div><h3 className="text-sm font-semibold">移出当前班级</h3><p className="mt-1 text-xs text-muted-foreground">解除当前关系，保留账号与历史；学员将无法通过该班级登录。</p></div><Button variant="destructive" disabled={busy || !detail || !canManageSource} onClick={() => setPending('remove')}>移出班级</Button></section> : null}
    </div>
    <ConfirmActionDialog open={Boolean(pending)} title={pending === 'remove' ? '移出班级' : pending === 'restore' ? '恢复班级关系' : '确认调班'} description={pending === 'remove' ? `确认将“${row.displayName || row.username}”移出“${sourceClass?.name ?? ''}”？账号及历史记录保留，旧班级登录立即失效。` : `确认将“${row.displayName || row.username}”${pending === 'restore' ? '恢复到' : '调入'}“${target?.name ?? ''}”？目标用户名为“${username}”，身份与密码不变，历史班级记录保留。`} confirmLabel={pending === 'remove' ? '确认移出' : pending === 'restore' ? '确认恢复' : '确认调班'} pending={busy} onOpenChange={open => { if (!open) setPending(null); }} onConfirm={() => void submit()} />
  </>;
  if (isPage) return <><section className="admin-workbench-surface">
    <AdminPageHeader title={deleteReceipt ? deleteReceipt.accountDeletedAt ? '学员账号已删除' : '学员账号删除处理中' : detail ? row.username : '学员详情'} action={<>{onOpenOperations ? <Button variant="outline" disabled={busy || !detail && !deleteReceipt} onClick={onOpenOperations}>账号操作记录</Button> : null}<Button variant="outline" disabled={busy} onClick={onClose}>返回列表</Button></>} />
    <div className="mt-5">{deleteReceipt ? <AdminNotice tone={deleteReceipt.accountDeletedAt ? "success" : "warning"}>{deleteReceipt.message} 账号操作记录保留原请求及分项处理结果。</AdminNotice> : detail ? content : error ? <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void load()}>重新加载</Button>}>{error}</AdminNotice> : <ContentActivity label="正在加载学员详情" />}</div>
  </section>{accountDialog}</>;
  return <><AdminDialog open title={`学员详情 · ${row.username}`} size="wide" pending={busy} onOpenChange={open => { if (!open) onClose(); }} footer={<Button variant="outline" disabled={busy} onClick={onClose}>关闭</Button>}>{deleteReceipt ? <AdminNotice tone="warning">{deleteReceipt.message}</AdminNotice> : content}</AdminDialog>{accountDialog}</>;
}
