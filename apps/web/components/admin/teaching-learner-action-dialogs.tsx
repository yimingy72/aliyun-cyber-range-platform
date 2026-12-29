'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { CalendarClock, GraduationCap, KeyRound, User } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { AdminProfile } from '@/lib/admin-types';
import {
  fetchTeachingLearner,
  hasTeachingPermission,
  renameTeachingLearner,
  restoreClassLearner,
  transferClassLearner,
  type ManagedLearner,
  type TeachingClass,
  type TeachingLearnerDetail,
} from '@/lib/teaching-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { AccountPasswordRecord } from './account-password-record';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { useAbortController, useLatestRef } from './shared/use-async-helpers';
import { TeachingClassSelect } from './teaching-class-select';
import { learnerAccountState, learnerStateLabel, localDateTime } from './teaching-display';
import { teachingErrorMessage } from './teaching-workspace-scope';

const BLOCK_REASON_LABELS: Record<string, string> = {
  manual_disabled: '账号被手工禁用',
  external_disabled: '外部身份已停用',
  identity_sync_pending: '身份同步待完成',
  password_reset_pending: '密码更新待完成',
  account_delete_pending: '登录账号删除待完成',
  account_deleted: '登录账号已删除',
  legacy_review: '历史身份待核验',
  no_active_class: '等待分班',
};

export function learnerBlockLabel(reason: string) {
  if (reason.startsWith('class_expired')) return '班级已到期';
  if (reason.startsWith('class_unassigned')) return '等待分班';
  if (reason.startsWith('teacher_manual_disabled:')) return '本班老师手工禁用';
  return BLOCK_REASON_LABELS[reason] || '账号权限待核验';
}

export function syncLabel(item: { state: string; errorCode: string | null }) {
  if (item.errorCode === 'external_disabled') return '外部身份停用，需管理员核验';
  if (item.errorCode === 'other_access_block' || item.errorCode === 'lifecycle_changed') {
    return '仍有其他访问限制，请先处理对应原因';
  }
  if (item.state === 'completed') return '身份同步已完成';
  if (item.state === 'superseded') return '已由新的变更取代';
  return item.errorCode ? '身份服务暂未确认，系统将自动重试' : '正在同步身份状态';
}

export function hasSyncAnomaly(row: ManagedLearner) {
  if (row.syncSummary?.failed || row.syncSummary?.pending) return true;
  if (Array.isArray(row.sync)) return row.sync.some((item) => item.state !== 'completed' || Boolean(item.errorCode));
  if (row.sync && !Array.isArray(row.sync)) return !['synced', 'completed'].includes(row.sync.status);
  return false;
}

export function syncAnomalyMessage(row: ManagedLearner) {
  if (Array.isArray(row.sync)) {
    const failed = row.sync.find((item) => item.errorCode || item.state === 'failed');
    if (failed) return `身份同步异常：${syncLabel(failed)}`;
    if (row.syncSummary?.pending || row.sync.some((item) => item.state !== 'completed')) return '身份状态同步中，请稍候核对。';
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
  if (typeof learner.accountActions?.allowedActions.viewPassword === 'boolean') return learner.accountActions.allowedActions.viewPassword;
  const activeClassIds = learner.classes.filter((item) => item.current !== false && !item.removedAt).map((item) => item.id);
  if (learner.currentClassId && !activeClassIds.includes(learner.currentClassId)) activeClassIds.unshift(learner.currentClassId);
  if (!workspaceId) return false;
  return activeClassIds.length
    ? activeClassIds.some((classId) => hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId, classId))
    : hasTeachingPermission(profile, 'teaching.learner.password.read', workspaceId);
}

export function useTeachingLearnerLoader(
  learnerId: string,
  token: string,
  workspaceId: string,
  isPlatformAdmin: boolean,
  fallbackError: string,
  onLoaded?: (row: TeachingLearnerDetail) => void,
  onReset?: () => void,
) {
  const base = resolveAdminApiBaseUrl();
  const [detail, setDetail] = useState<TeachingLearnerDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { nextSignal, abort } = useAbortController();
  const callbacksRef = useLatestRef({ fallbackError, onLoaded, onReset });

  const load = useCallback(async () => {
    const controller = nextSignal();
    setError(null);
    setLoading(true);
    try {
      const row = await fetchTeachingLearner(base, token, learnerId, { workspaceId, signal: controller.signal });
      if (!controller.signal.aborted) {
        setDetail(row);
        callbacksRef.current.onLoaded?.(row);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
          setDetail(null);
          callbacksRef.current.onReset?.();
        }
        setError(teachingErrorMessage(getErrorMessage(failure, callbacksRef.current.fallbackError), isPlatformAdmin));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [base, token, learnerId, workspaceId, isPlatformAdmin, nextSignal, callbacksRef]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void load();
    });
    return () => {
      active = false;
      abort();
    };
  }, [load, abort]);

  return { base, detail, setDetail, loading, error, setError, nextSignal, abort, load };
}

export function resolveLearnerClassState(
  detail: TeachingLearnerDetail | null,
  learner: ManagedLearner,
  classes: TeachingClass[],
  profile: AdminProfile | null,
  workspaceId: string,
  writable: boolean,
  excludeActiveIds = false,
) {
  const row = detail ?? learner;
  const activeClasses = row.classes.filter((item) => item.current !== false && !item.removedAt);
  const activeIds = new Set(activeClasses.map((item) => item.id));
  const currentClass = activeClasses[0];
  const currentClassId = detail ? detail.currentClassId : (learner.currentClassId ?? currentClass?.id);
  const hasCurrentClass = Boolean(detail ? detail.currentClassId : (learner.currentClassId || currentClass?.id));
  const sourceClass = classes.find((item) => item.id === currentClassId);
  const canManageSource = writable
    && Boolean(sourceClass && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, sourceClass.id));
  const targetClasses = classes.filter(
    (item) =>
      (excludeActiveIds ? !activeIds.has(item.id) : item.id !== sourceClass?.id)
      && item.cloudWorkspaceId === workspaceId
      && item.expiresAt
      && Date.parse(item.expiresAt) > Date.now()
      && item.lifecycleVersion !== undefined
      && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, item.id),
  );
  return { row, activeClasses, currentClass, hasCurrentClass, sourceClass, canManageSource, targetClasses };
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
  const { nextSignal, clear } = useAbortController();
  const trimmed = displayName.trim();
  const invalid = !trimmed || trimmed.length > 80;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || invalid) return;
    const controller = nextSignal();
    setBusy(true);
    setError(null);
    try {
      await renameTeachingLearner(
        resolveAdminApiBaseUrl(),
        token,
        learner.id,
        { displayName: trimmed },
        { workspaceId, signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        await onRenamed();
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(teachingErrorMessage(getErrorMessage(failure, '重命名失败，请重试。'), isPlatformAdmin));
      }
    } finally {
      clear(controller);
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
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" form="teaching-learner-rename-form" disabled={busy || invalid}>
            {busy ? '正在保存…' : '确认'}
          </Button>
        </>
      }
    >
      <form id="teaching-learner-rename-form" className="grid gap-3" onSubmit={(event) => void submit(event)}>
        <AdminFormField label="学员显示名" htmlFor="learner-display-name">
          <Input
            id="learner-display-name"
            required
            maxLength={80}
            disabled={busy}
            placeholder="请输入学员显示名"
            value={displayName}
            onChange={(e) => setDisplayName(e.currentTarget.value)}
          />
        </AdminFormField>
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      </form>
    </AdminDialog>
  );
}

export function TeachingLearnerSummaryDialog({
  learner,
  classes,
  token,
  profile,
  workspaceId,
  isPlatformAdmin,
  returnFocusId,
  onOpenOperations,
  onResetPassword,
  onClose,
}: {
  learner: ManagedLearner;
  classes: TeachingClass[];
  token: string;
  profile: AdminProfile | null;
  workspaceId: string;
  isPlatformAdmin: boolean;
  returnFocusId?: string;
  onOpenOperations?: () => void;
  onResetPassword?: () => void;
  onClose: () => void;
}) {
  const { detail, error, setError, load } = useTeachingLearnerLoader(
    learner.id,
    token,
    workspaceId,
    isPlatformAdmin,
    '学员详情加载失败，请重试。',
  );
  const { row, activeClasses, currentClass, sourceClass } = resolveLearnerClassState(detail, learner, classes, profile, workspaceId, false);
  const expiry = detail?.expiresAt ?? learner.expiresAt ?? sourceClass?.expiresAt ?? currentClass?.expiresAt ?? null;
  const canViewPassword = canViewTeachingLearnerPassword(row, profile, workspaceId);
  const canResetPassword = Boolean(
    onResetPassword && (detail?.accountActions?.allowedActions.resetPassword ?? learner.accountActions?.allowedActions.resetPassword ?? true),
  );
  const syncText = hasSyncAnomaly(row) ? syncAnomalyMessage(row) : null;
  const syncFailed = Boolean(
    row.syncSummary?.failed
    || (!Array.isArray(row.sync) && row.sync?.status === 'failed')
    || (Array.isArray(row.sync) && row.sync.some((item) => Boolean(item.errorCode) || item.state === 'failed')),
  );
  const accountState = learnerAccountState(row);
  const avatarText = (row.displayName?.trim() || row.username?.trim() || '').slice(0, 1).toUpperCase();

  return (
    <AdminDialog
      open
      size="standard"
      title="学员详情"
      returnFocusId={returnFocusId}
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={
        <>
          {onOpenOperations ? <Button type="button" variant="outline" onClick={onOpenOperations}>操作记录</Button> : null}
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="grid min-w-0 grid-cols-1 gap-4 wrap-anywhere">
        {error ? (
          <AdminNotice
            tone="error"
            actions={<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重新加载</Button>}
          >
            {error}
          </AdminNotice>
        ) : null}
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
          <span className={`admin-pill shrink-0 admin-pill-${accountState === 'active' ? 'success' : 'warning'}`}>
            {learnerStateLabel(row)}
          </span>
        </div>

        <dl className="grid grid-cols-1 gap-3 rounded-[var(--radius)] border border-border bg-card p-3.5 text-sm sm:grid-cols-2">
          <div className="grid min-w-0 content-start gap-1.5">
            <dt className="flex items-center gap-1 text-xs text-muted-foreground">
              <GraduationCap className="size-3.5" aria-hidden="true" />
              <span>所属班级</span>
            </dt>
            <dd className="flex flex-wrap gap-1.5">
              {activeClasses.length ? activeClasses.map((item) => (
                <span
                  key={item.id}
                  className="inline-flex max-w-full items-center rounded-[var(--radius)] border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground"
                  title={item.name}
                >
                  <span className="truncate">{item.name}</span>
                </span>
              )) : <span className="text-xs text-muted-foreground">待分班</span>}
            </dd>
          </div>
          <div className="grid min-w-0 content-start gap-1.5">
            <dt className="flex items-center gap-1 text-xs text-muted-foreground">
              <CalendarClock className="size-3.5" aria-hidden="true" />
              <span>到期时间</span>
            </dt>
            <dd className="font-mono text-xs text-foreground">{localDateTime(expiry) || '待分班'}</dd>
          </div>
        </dl>

        {row.accessBlockReasons?.length ? (
          <AdminNotice tone="warning">访问受限：{row.accessBlockReasons.map(learnerBlockLabel).join('、')}</AdminNotice>
        ) : null}
        {syncText ? <AdminNotice tone={syncFailed ? 'error' : 'info'}>{syncText}</AdminNotice> : null}

        {canViewPassword && !error ? (
          <div className="grid gap-2.5 rounded-[var(--radius)] border border-border bg-muted/20 p-3.5">
            <AccountPasswordRecord
              key={`${row.id}:${row.currentClassId ?? currentClass?.id ?? ''}:${row.username}:${workspaceId}`}
              kind="learner"
              id={row.id}
              token={token}
              workspaceId={workspaceId}
              heading={<><KeyRound className="size-3.5" aria-hidden="true" /><span>登录凭据</span></>}
              onResetPassword={canResetPassword ? onResetPassword : undefined}
              onDenied={(failure) => { setError(teachingErrorMessage(failure.message, isPlatformAdmin)); }}
            />
          </div>
        ) : null}
      </div>
    </AdminDialog>
  );
}

export function TeachingLearnerClassDialog({
  learner,
  classes,
  classesLoading = false,
  classesError = null,
  onRetryClasses,
  token,
  profile,
  workspaceId,
  writable,
  isPlatformAdmin,
  returnFocusId,
  onClose,
  onChanged,
  onNotice,
}: {
  learner: ManagedLearner;
  classes: TeachingClass[];
  classesLoading?: boolean;
  classesError?: string | null;
  onRetryClasses?: () => void;
  token: string;
  profile: AdminProfile | null;
  workspaceId: string;
  writable: boolean;
  isPlatformAdmin: boolean;
  returnFocusId?: string;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
  onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [username, setUsername] = useState(learner.username);
  const { base, detail, setDetail, loading, error, setError, nextSignal, load } = useTeachingLearnerLoader(
    learner.id,
    token,
    workspaceId,
    isPlatformAdmin,
    '学员信息加载失败，请重试。',
    (row) => setUsername(row.username),
    () => {
      setTargetId('');
      setUsername('');
    },
  );
  const { row, currentClass, hasCurrentClass, sourceClass, canManageSource, targetClasses } =
    resolveLearnerClassState(detail, learner, classes, profile, workspaceId, writable, true);
  const target = targetClasses.find((item) => item.id === targetId);
  const canSubmit = hasCurrentClass
    ? Boolean(detail && !classesLoading && !classesError && canManageSource && sourceClass?.lifecycleVersion !== undefined && target && username.trim())
    : Boolean(detail && !classesLoading && !classesError && !hasCurrentClass && target && username.trim() && writable);

  async function submit() {
    if (!canSubmit || busy || !target) return;
    const controller = nextSignal();
    setBusy(true);
    setError(null);
    try {
      if (hasCurrentClass && sourceClass) {
        await transferClassLearner(
          base,
          token,
          sourceClass.id,
          row.id,
          {
            targetClassId: target.id,
            username: username.trim(),
            expectedVersion: sourceClass.lifecycleVersion,
            targetExpectedVersion: target.lifecycleVersion!,
          },
          { workspaceId, signal: controller.signal },
        );
      } else {
        await restoreClassLearner(
          base,
          token,
          target.id,
          row.id,
          { username: username.trim(), expectedVersion: target.lifecycleVersion },
          { workspaceId, signal: controller.signal },
        );
      }
      if (!controller.signal.aborted) {
        await onChanged();
        onNotice(hasCurrentClass ? '调班完成，学员身份和密码保持不变。' : '已恢复班级关系，身份同步完成后可登录。');
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && [401, 403, 404].includes(failure.status)) {
          setDetail(null);
          setTargetId('');
          setUsername('');
        }
        setError(teachingErrorMessage(getErrorMessage(failure, '操作失败，请重试。'), isPlatformAdmin));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <AdminDialog
      open
      size="standard"
      title={hasCurrentClass ? '调班' : '恢复班级'}
      pending={busy}
      returnFocusId={returnFocusId}
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" disabled={busy || loading || classesLoading || !canSubmit} onClick={() => void submit()}>
            {busy ? '处理中…' : hasCurrentClass ? '确认调班' : '确认恢复'}
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 gap-4">
        {error ? (
          <AdminNotice
            tone="error"
            actions={<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load()}>重新加载</Button>}
          >
            {error}
          </AdminNotice>
        ) : null}
        {classesError ? (
          <AdminNotice
            tone="error"
            actions={
              onRetryClasses ? (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRetryClasses}>重新加载班级</Button>
              ) : undefined
            }
          >
            {classesError}
          </AdminNotice>
        ) : null}
        <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">学员</dt>
          <dd className="break-all font-medium">{row.username || '—'}</dd>
          {hasCurrentClass ? (
            <>
              <dt className="text-muted-foreground">当前班级</dt>
              <dd>{sourceClass?.name || currentClass?.name || '班级资料暂不可用'}</dd>
            </>
          ) : null}
        </dl>
        {(loading && !detail) || classesLoading ? (
          <ContentActivity label="正在加载班级与学员信息" />
        ) : (
          <>
            <AdminFormField label="目标班级">
              <TeachingClassSelect
                label="目标班级"
                classes={targetClasses}
                value={targetId}
                onValueChange={setTargetId}
                placeholder={targetClasses.length ? '请选择目标班级' : '暂无可调入的有效班级'}
                disabled={busy || !detail || !writable || Boolean(classesError) || !targetClasses.length}
              />
            </AdminFormField>
            <AdminFormField htmlFor="learner-class-username" label="目标用户名">
              <Input
                id="learner-class-username"
                aria-label="目标用户名"
                disabled={busy || !detail || !writable}
                maxLength={64}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </AdminFormField>
            {target ? (
              <p className="text-xs text-muted-foreground">
                目标班级有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span>。
              </p>
            ) : null}
          </>
        )}
      </div>
    </AdminDialog>
  );
}
