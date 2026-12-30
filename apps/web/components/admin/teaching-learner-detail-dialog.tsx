'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminApiError } from '@/lib/admin-api';
import type { AdminProfile } from '@/lib/admin-types';
import {
  removeClassLearner,
  restoreClassLearner,
  transferClassLearner,
  type ManagedLearner,
  type TeachingClass,
  type TeachingLearnerAccountAction,
  type TeachingLearnerOperation,
} from '@/lib/teaching-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { AccountPasswordRecord } from './account-password-record';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { PasswordViewDialog } from './shared/password-view-dialog';
import { TeachingClassSelect } from './teaching-class-select';
import { learnerAccountState, learnerStateLabel, localDateTime } from './teaching-display';
import { TeachingLearnerAccountButtons, TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import {
  hasSyncAnomaly,
  learnerBlockLabel,
  resolveLearnerClassState,
  syncAnomalyMessage,
  syncLabel,
  TeachingLearnerClassDialog,
  TeachingLearnerRenameDialog,
  TeachingLearnerSummaryDialog,
  useTeachingLearnerLoader,
} from './teaching-learner-action-dialogs';
import { teachingErrorMessage } from './teaching-workspace-scope';

export {
  canViewTeachingLearnerPassword,
  learnerBlockLabel,
  TeachingLearnerClassDialog,
  TeachingLearnerRenameDialog,
  TeachingLearnerSummaryDialog,
} from './teaching-learner-action-dialogs';

export function TeachingLearnerDetailDialog({
  learner,
  classes,
  token,
  profile,
  workspaceId,
  writable,
  isPlatformAdmin,
  presentation = 'dialog',
  returnFocusId,
  onOpenOperations,
  onClose,
  onChanged,
  onNotice,
}: {
  learner: ManagedLearner;
  classes: TeachingClass[];
  token: string;
  profile: AdminProfile | null;
  workspaceId: string;
  writable: boolean;
  isPlatformAdmin: boolean;
  presentation?: 'dialog' | 'page';
  returnFocusId?: string;
  onOpenOperations?: () => void;
  onClose: () => void;
  onChanged: () => void;
  onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [username, setUsername] = useState(learner.username);
  const [accountAction, setAccountAction] = useState<TeachingLearnerAccountAction | null>(null);
  const [deleteReceipt, setDeleteReceipt] = useState<TeachingLearnerOperation | null>(null);
  const [pending, setPending] = useState<'transfer' | 'remove' | 'restore' | null>(null);
  const { base, detail, setDetail, error, setError, nextSignal, load } = useTeachingLearnerLoader(
    learner.id,
    token,
    workspaceId,
    isPlatformAdmin,
    '学员详情加载失败，请重试。',
    (row) => setUsername(row.username),
    () => {
      setPending(null);
      setTargetId('');
      setUsername('');
    },
  );
  const { row, currentClass, hasCurrentClass, sourceClass, canManageSource, targetClasses } =
    resolveLearnerClassState(detail, learner, classes, profile, workspaceId, writable);
  const isPage = presentation === 'page';
  const target = targetClasses.find((item) => item.id === targetId);
  const canTransfer = Boolean(detail && canManageSource && sourceClass?.lifecycleVersion !== undefined && target && username.trim());
  const canRestore = Boolean(detail && !hasCurrentClass && target && username.trim() && writable);

  async function submit() {
    if (!pending || busy) return;
    const controller = nextSignal();
    setBusy(true);
    setError(null);
    try {
      if (pending === 'transfer' && canTransfer && sourceClass && target) {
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
      } else if (pending === 'remove' && canManageSource && sourceClass) {
        await removeClassLearner(base, token, sourceClass.id, row.id, { workspaceId, signal: controller.signal });
      } else if (pending === 'restore' && canRestore && target) {
        await restoreClassLearner(
          base,
          token,
          target.id,
          row.id,
          { username: username.trim(), expectedVersion: target.lifecycleVersion },
          { workspaceId, signal: controller.signal },
        );
      } else {
        return;
      }
      if (!controller.signal.aborted) {
        onChanged();
        onNotice(
          pending === 'remove'
            ? '已移出班级，账号与历史记录保留。'
            : pending === 'restore'
              ? '已恢复班级关系，身份同步完成后可登录。'
              : '调班完成，学员身份和密码保持不变。',
        );
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setPending(null);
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

  const accountDialog = accountAction && detail ? (
    <TeachingLearnerAccountDialog
      key={`${profile?.id}:${workspaceId}:${detail.id}:${accountAction}`}
      learner={detail}
      action={accountAction}
      actorId={profile?.id}
      token={token}
      workspaceId={workspaceId}
      isPlatformAdmin={isPlatformAdmin}
      onClose={() => {
        setAccountAction(null);
        if (deleteReceipt) setDetail(null);
        else void load();
      }}
      onChanged={(result) => {
        onChanged();
        onNotice(result.message, result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning');
        if (result.type === 'learner_delete') setDeleteReceipt(result);
      }}
      onRevoked={() => {
        setDetail(null);
        setPending(null);
        setUsername('');
        setTargetId('');
        setError('账号管理范围已变化，请重新加载学员详情。');
      }}
    />
  ) : null;

  const content = (
    <>
      <div className="grid min-w-0 grid-cols-1 gap-5 wrap-anywhere">
        {error ? (
          <AdminNotice
            tone="error"
            actions={<Button variant="outline" disabled={busy} onClick={() => void load()}>重新加载</Button>}
          >
            {error}
          </AdminNotice>
        ) : null}
        <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
          {isPage ? (
            <>
              <dt className="text-muted-foreground">用户名</dt>
              <dd>{row.username || '—'}</dd>
            </>
          ) : null}
          {row.displayName && row.displayName !== row.username ? (
            <>
              <dt className="text-muted-foreground">显示名</dt>
              <dd>{row.displayName}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">当前班级</dt>
          <dd>{sourceClass?.name || currentClass?.name || (hasCurrentClass ? '班级资料暂不可用' : '待分班')}</dd>
          <dt className="text-muted-foreground">到期时间</dt>
          <dd className="font-mono text-xs">{localDateTime(detail?.expiresAt ?? sourceClass?.expiresAt ?? null) || '等待分班'}</dd>
          <dt className="text-muted-foreground">账号状态</dt>
          <dd>
            <span className={`admin-pill admin-pill-${learnerAccountState(row) === 'active' ? 'success' : 'warning'}`}>
              {learnerStateLabel(row)}
            </span>
          </dd>
        </dl>
        {row.accessBlockReasons?.length ? (
          <AdminNotice tone="warning">
            <div className="grid gap-1">
              <strong>当前访问受限</strong>
              {row.accessBlockReasons.map((r) => <span key={r}>{learnerBlockLabel(r)}</span>)}
            </div>
          </AdminNotice>
        ) : null}
        {hasSyncAnomaly(row) ? (
          Array.isArray(row.sync) && row.sync.length ? (
            <AdminNotice tone={row.syncSummary?.failed ? 'error' : 'info'}>
              <div className="grid gap-1">
                <span>身份同步{row.syncSummary?.failed ? '存在失败' : '处理中'}</span>
                {row.sync
                  .filter((item) => item.state !== 'completed' || Boolean(item.errorCode))
                  .slice(0, 3)
                  .map((item) => <span className="text-xs" key={item.id}>{syncLabel(item)}</span>)}
              </div>
            </AdminNotice>
          ) : (
            <AdminNotice tone={(!Array.isArray(row.sync) && row.sync?.status === 'failed') || row.syncSummary?.failed ? 'error' : 'info'}>
              {syncAnomalyMessage(row)}
            </AdminNotice>
          )
        ) : null}
        {detail && !error && !accountAction ? (
          <AccountPasswordRecord
            key={`${detail.id}:${detail.currentClassId ?? currentClass?.id ?? ''}:${detail.username}:${workspaceId}:${writable}`}
            kind="learner"
            id={detail.id}
            token={token}
            workspaceId={workspaceId}
            onResetPassword={writable && detail.accountActions?.allowedActions.resetPassword ? () => setAccountAction('resetPassword') : undefined}
            onDenied={(failure) => {
              setDetail(null);
              setError(teachingErrorMessage(failure.message, isPlatformAdmin));
            }}
          />
        ) : null}
        {detail && writable ? (
          <section aria-label="学员账号管理" className="grid gap-3 border-t border-border pt-4">
            <h3 className="text-sm font-semibold">登录账号</h3>
            <TeachingLearnerAccountButtons learner={detail} disabled={busy} onAction={setAccountAction} />
          </section>
        ) : null}
        <section aria-label="学员班级管理" className="@container grid min-w-0 grid-cols-1 gap-3 border-t border-border pt-4">
          <div>
            <h3 className="text-sm font-semibold">{hasCurrentClass ? '调班' : '恢复班级关系'}</h3>
          </div>
          <div className="grid grid-cols-1 items-end gap-3 @min-[36rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto]">
            <AdminFormField label="目标班级">
              <TeachingClassSelect
                label="调班目标班级"
                classes={targetClasses}
                value={targetId}
                onValueChange={setTargetId}
                placeholder="请选择可管理的班级"
                disabled={busy || !detail || !writable || !targetClasses.length}
              />
            </AdminFormField>
            <AdminFormField htmlFor="transfer-username" label="目标班级用户名">
              <Input
                id="transfer-username"
                aria-label="目标班级用户名"
                disabled={busy || !detail || !writable}
                maxLength={64}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </AdminFormField>
            <Button
              disabled={busy || !(hasCurrentClass ? canTransfer : canRestore)}
              onClick={() => setPending(hasCurrentClass ? 'transfer' : 'restore')}
            >
              {hasCurrentClass ? '预览调班' : '恢复到班级'}
            </Button>
          </div>
          {target ? (
            <p className="text-xs text-muted-foreground">
              目标班级有效至 <span className="font-mono">{localDateTime(target.expiresAt)}</span>。
            </p>
          ) : null}
        </section>
        {sourceClass ? (
          <section className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <div>
              <h3 className="text-sm font-semibold">移出当前班级</h3>
              <p className="mt-1 text-xs text-muted-foreground">移出后旧班级登录失效，历史记录保留。</p>
            </div>
            <Button variant="destructive" disabled={busy || !detail || !canManageSource} onClick={() => setPending('remove')}>
              移出班级
            </Button>
          </section>
        ) : null}
      </div>
      <ConfirmActionDialog
        open={Boolean(pending)}
        title={pending === 'remove' ? '移出班级' : pending === 'restore' ? '恢复班级关系' : '确认调班'}
        description={
          pending === 'remove'
            ? `将“${row.displayName || row.username}”移出“${sourceClass?.name ?? ''}”？历史记录保留。`
            : `将“${row.displayName || row.username}”${pending === 'restore' ? '恢复到' : '调入'}“${target?.name ?? ''}”（用户名 ${username}）？`
        }
        confirmLabel={pending === 'remove' ? '确认移出' : pending === 'restore' ? '确认恢复' : '确认调班'}
        pending={busy}
        onOpenChange={(open) => { if (!open) setPending(null); }}
        onConfirm={() => void submit()}
      />
    </>
  );

  if (isPage) {
    return (
      <>
        <section className="admin-workbench-surface">
          <AdminPageHeader
            title={
              deleteReceipt
                ? deleteReceipt.accountDeletedAt ? '学员账号已删除' : '学员账号删除处理中'
                : detail ? row.username : '学员详情'
            }
            action={
              <>
                {onOpenOperations ? (
                  <Button variant="outline" disabled={busy || (!detail && !deleteReceipt)} onClick={onOpenOperations}>
                    账号操作记录
                  </Button>
                ) : null}
                <Button variant="outline" disabled={busy} onClick={onClose}>返回列表</Button>
              </>
            }
          />
          <div className="mt-5">
            {deleteReceipt ? (
              <AdminNotice tone={deleteReceipt.accountDeletedAt ? 'success' : 'warning'}>
                {deleteReceipt.message} 账号操作记录保留原请求及分项处理结果。
              </AdminNotice>
            ) : detail ? (
              content
            ) : error ? (
              <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void load()}>重新加载</Button>}>
                {error}
              </AdminNotice>
            ) : (
              <ContentActivity label="正在加载学员详情" />
            )}
          </div>
        </section>
        {accountDialog}
      </>
    );
  }

  return (
    <>
      <AdminDialog
        open
        title={row.username ? `学员详情 · ${row.username}` : '学员详情'}
        size="wide"
        pending={busy}
        returnFocusId={returnFocusId}
        onOpenChange={(open) => { if (!open) onClose(); }}
        footer={
          <>
            {onOpenOperations ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy || (!detail && !deleteReceipt)}
                onClick={onOpenOperations}
              >
                账号操作记录
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              关闭
            </Button>
          </>
        }
      >
        {deleteReceipt ? (
          <AdminNotice tone="warning">{deleteReceipt.message}</AdminNotice>
        ) : detail ? (
          content
        ) : error ? (
          <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void load()}>重新加载</Button>}>
            {error}
          </AdminNotice>
        ) : (
          <ContentActivity label="正在加载学员详情" />
        )}
      </AdminDialog>
      {accountDialog}
    </>
  );
}

export type LearnerTarget = { learner: ManagedLearner; returnFocusId: string };
export type LearnerAccountTarget = {
  learner: ManagedLearner;
  action: TeachingLearnerAccountAction;
  returnFocusId?: string;
};
export type LearnerRemoveTarget = { learner: ManagedLearner; classRow: TeachingClass; returnFocusId: string };

export function TeachingLearnerRowModals({
  token,
  workspaceId,
  profile,
  classes,
  transferClasses,
  transferClassesLoading,
  transferClassesError,
  onRetryTransferClasses,
  writableWorkspace,
  isPlatformAdmin,
  detailTarget,
  passwordTarget,
  renameTarget,
  classTarget,
  removeTarget,
  removing,
  accountTarget,
  onCloseDetail,
  onOpenOperations,
  onStartResetPassword,
  onClosePassword,
  onCloseRename,
  onRenamed,
  onCloseClass,
  onCloseRemove,
  onConfirmRemove,
  onCloseAccount,
  onChanged,
  onAccountChanged,
  onAccountRevoked,
  onNotice,
}: {
  token: string;
  workspaceId: string;
  profile: AdminProfile | null;
  classes: TeachingClass[];
  transferClasses: TeachingClass[];
  transferClassesLoading: boolean;
  transferClassesError: string | null;
  onRetryTransferClasses: () => void;
  writableWorkspace: boolean;
  isPlatformAdmin: boolean;
  detailTarget: LearnerTarget | null;
  passwordTarget: LearnerTarget | null;
  renameTarget: LearnerTarget | null;
  classTarget: LearnerTarget | null;
  removeTarget: LearnerRemoveTarget | null;
  removing: boolean;
  accountTarget: LearnerAccountTarget | null;
  onCloseDetail: () => void;
  onOpenOperations: (learner: ManagedLearner) => void;
  onStartResetPassword: (learner: ManagedLearner, returnFocusId: string) => void;
  onClosePassword: () => void;
  onCloseRename: () => void;
  onRenamed: () => Promise<void>;
  onCloseClass: () => void;
  onCloseRemove: () => void;
  onConfirmRemove: () => void;
  onCloseAccount: () => void;
  onChanged: () => void | Promise<void>;
  onAccountChanged: (result: TeachingLearnerOperation) => Promise<void>;
  onAccountRevoked: () => void;
  onNotice: (message: string, tone?: AdminNoticeTone) => void;
}) {
  return (
    <>
      {detailTarget ? (
        <TeachingLearnerSummaryDialog
          key={detailTarget.learner.id}
          learner={detailTarget.learner}
          classes={classes}
          token={token}
          profile={profile}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          returnFocusId={detailTarget.returnFocusId}
          onOpenOperations={() => {
            const target = detailTarget.learner;
            onCloseDetail();
            onOpenOperations(target);
          }}
          onResetPassword={
            writableWorkspace && detailTarget.learner.accountActions?.allowedActions.resetPassword
              ? () => {
                  const { learner: target, returnFocusId } = detailTarget;
                  onCloseDetail();
                  onStartResetPassword(target, returnFocusId);
                }
              : undefined
          }
          onClose={onCloseDetail}
        />
      ) : null}

      {passwordTarget ? (
        <PasswordViewDialog
          open
          returnFocusId={passwordTarget.returnFocusId}
          onClose={onClosePassword}
          recordProps={{
            kind: 'learner',
            id: passwordTarget.learner.id,
            token,
            workspaceId,
            onResetPassword:
              writableWorkspace && passwordTarget.learner.accountActions?.allowedActions.resetPassword
                ? () => {
                    const { learner: target, returnFocusId } = passwordTarget;
                    onClosePassword();
                    onStartResetPassword(target, returnFocusId);
                  }
                : undefined,
            onClose: onClosePassword,
          }}
        />
      ) : null}

      {renameTarget ? (
        <TeachingLearnerRenameDialog
          key={renameTarget.learner.id}
          learner={renameTarget.learner}
          token={token}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          returnFocusId={renameTarget.returnFocusId}
          onClose={onCloseRename}
          onRenamed={onRenamed}
        />
      ) : null}

      {classTarget ? (
        <TeachingLearnerClassDialog
          key={classTarget.learner.id}
          learner={classTarget.learner}
          classes={transferClasses}
          classesLoading={transferClassesLoading}
          classesError={transferClassesError}
          onRetryClasses={onRetryTransferClasses}
          token={token}
          profile={profile}
          workspaceId={workspaceId}
          writable={writableWorkspace}
          isPlatformAdmin={isPlatformAdmin}
          returnFocusId={classTarget.returnFocusId}
          onClose={onCloseClass}
          onChanged={onChanged}
          onNotice={onNotice}
        />
      ) : null}

      {removeTarget ? (
        <ConfirmActionDialog
          open
          title="移出当前班级"
          description={`将“${removeTarget.learner.displayName || removeTarget.learner.username}”移出“${removeTarget.classRow.name}”？历史记录保留。`}
          confirmLabel="确认移出"
          returnFocusId={removeTarget.returnFocusId}
          pending={removing}
          onOpenChange={(open) => {
            if (!open && !removing) onCloseRemove();
          }}
          onConfirm={onConfirmRemove}
        />
      ) : null}

      {accountTarget ? (
        <TeachingLearnerAccountDialog
          key={`${accountTarget.learner.id}:${accountTarget.action}`}
          learner={accountTarget.learner}
          action={accountTarget.action}
          actorId={profile?.id}
          token={token}
          workspaceId={workspaceId}
          isPlatformAdmin={isPlatformAdmin}
          returnFocusId={accountTarget.returnFocusId}
          onClose={onCloseAccount}
          onChanged={onAccountChanged}
          onRevoked={onAccountRevoked}
        />
      ) : null}
    </>
  );
}
