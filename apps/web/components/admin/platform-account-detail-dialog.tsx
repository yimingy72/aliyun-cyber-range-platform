'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { KeyRound } from 'lucide-react';
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import {
  fetchPlatformAccount,
  moduleLabels,
  operationState,
  revokeAccountRole,
  scopeLabels,
  type IdentityOperation,
  type PlatformAccountScope,
  type PlatformRole,
} from '@/lib/platform-accounts-api';
import { getErrorMessage, rememberStoredOperationId } from '@/lib/ui-utils';
import { AccountPasswordDialog } from './account-password-dialog';
import { AccountPasswordRecord } from './account-password-record';
import { IdentityOperationPanel } from './identity-operation-panel';
import { AccountActionDialog, type AccountAction } from './platform-account-action-dialog';
import { accountClassLabel, accountDisplayUsername, accountStatusLabel, accountTargetLabel } from './platform-account-display';
import { auditActionLabel, formatAccountTime } from './platform-audit-display';
import { AccountClassesTable } from './shared/account-classes-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { useAbortController } from './shared/use-async-helpers';
import { useAdminData } from './use-admin-data';

export { accountRoleScopes, type AccountAction } from './platform-account-action-dialog';

function KvItem({ label, children, full, wideGap }: { label: string; children: ReactNode; full?: boolean; wideGap?: boolean }) {
  return (
    <div className={`grid ${wideGap ? 'gap-1.5' : 'gap-1'}${full ? ' sm:col-span-2' : ''}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      {children}
    </div>
  );
}

export function PlatformAccountDetailDialog({
  id, actorId, token, writable, roles, onEdit, onClose, onChanged, onNotice,
  presentation = 'dialog', scope, initialAction, returnFocusId,
}: {
  presentation?: 'dialog' | 'page'; id: string; actorId: string; token: string; writable: boolean; roles: PlatformRole[];
  onEdit?: (account: { id: string; username: string }) => void; onClose: () => void; onChanged: () => void;
  onNotice: (message: string) => void; scope?: PlatformAccountScope; initialAction?: AccountAction; returnFocusId?: string;
}) {
  const view = scope?.view;
  const workspaceId = scope?.workspaceId;
  const recentAuditHeading = useId();
  const loader = useCallback(
    (base: string, value: string, signal: AbortSignal) =>
      view ? fetchPlatformAccount(base, value, id, signal, { view, workspaceId }) : fetchPlatformAccount(base, value, id, signal),
    [id, view, workspaceId],
  );
  const { data, error, reload } = useAdminData(loader);
  const canWrite = writable && !error;
  const [tab, setTab] = useState('profile');
  const [selfPasswordOpen, setSelfPasswordOpen] = useState(false);
  const [action, setAction] = useState<AccountAction | null>(initialAction ?? null);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localOperations, setLocalOperations] = useState<IdentityOperation[]>([]);
  const { nextSignal: nextRevokeSignal, abort: abortRevoke } = useAbortController();
  useEffect(() => () => abortRevoke(), [id, token, canWrite, abortRevoke]);
  useEffect(() => {
    if (!canWrite) {
      setAction(null);
      setRevoking(null);
      setLocalOperations([]);
    }
  }, [canWrite]);

  const operations = [
    ...localOperations,
    ...(data?.operations ?? []).filter((item) => !localOperations.some((own) => own.id === item.id)),
  ];
  const status = data && accountStatusLabel(data);
  const directAction = Boolean(initialAction && action);
  const canEdit = canWrite && (!scope || status !== '待核验');
  const canChangeIdentity = canEdit && id !== actorId;
  const canReset = canChangeIdentity && (!scope || (!data?.accessIssue && (status === '启用' || status === '有效')));
  const canEditStatus = canChangeIdentity && (!scope || data?.canChangeStatus !== false);
  const canRunAction = action === 'password' ? canReset : action === 'active' || action === 'disabled' ? canEditStatus : canEdit;

  function received(operation: IdentityOperation) {
    setLocalOperations((current) =>
      current.some((item) => item.id === operation.id)
        ? current.map((item) => (item.id === operation.id ? operation : item))
        : [operation, ...current],
    );
    if (operationState(operation).tone === 'success') {
      void reload();
      onChanged();
    }
  }

  async function revoke() {
    if (!revoking || busy || !canWrite) return;
    const controller = nextRevokeSignal();
    setBusy(true);
    setActionError(null);
    try {
      await revokeAccountRole(resolveAdminApiBaseUrl(), token, revoking.id, controller.signal);
      if (!controller.signal.aborted) {
        setRevoking(null);
        void reload();
        onChanged();
        onNotice('角色授权已撤销。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) setActionError(getErrorMessage(failure, '撤销失败，请重试。'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const hideDialogFrame = directAction || (presentation === 'dialog' && Boolean(action && data && canRunAction));
  const statusTone = status === '启用' || status === '有效' ? 'success' : status === '待核验' ? 'warning' : 'neutral';
  const statusBadge = status ? <span className={`admin-pill admin-pill-${statusTone}`}>{status}</span> : null;
  const activeAssignments = data?.assignments.filter((item) => item.status === 'active') ?? [];
  const activeRoleNames = [...new Set(activeAssignments.map((item) => item.role.name))];

  const detailFooter = (
    <div className="flex w-full flex-wrap items-center gap-2">
      {data && !error ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={!canEdit} onClick={() => {
            if (onEdit && data.accountLifecycle !== 'class_managed') onEdit({ id: data.id, username: accountDisplayUsername(data) });
            else setAction('edit');
          }}>编辑资料</Button>
          <Button size="sm" variant="outline" disabled={!canReset} onClick={() => setAction('password')}>重置密码</Button>
          <Button
            size="sm"
            variant={data.status === 'active' ? 'destructive' : 'outline'}
            disabled={!canEditStatus}
            onClick={() => setAction(data.status === 'active' ? 'disabled' : 'active')}
          >
            {data.status === 'active' ? '停用账号' : '启用账号'}
          </Button>
        </div>
      ) : null}
      <Button size="sm" variant="outline" className="ml-auto" onClick={onClose}>关闭</Button>
    </div>
  );

  return (
    <>
      {!hideDialogFrame ? (
        <AccountDetailFrame
          presentation={presentation} returnFocusId={returnFocusId} title={data ? accountDisplayUsername(data) : '用户详情'}
          titleBadge={statusBadge} footer={detailFooter} onClose={onClose}
        >
          {error ? (
            <div className="flex flex-1 items-start">
              <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void reload()}>重试加载</Button>}>
                {error}
              </AdminNotice>
            </div>
          ) : null}
          {!data && !error ? (
            <div className="flex flex-1 items-center justify-center"><ContentActivity label="正在加载用户详情" /></div>
          ) : data && !error ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {data.accountLifecycle === 'legacy_review' ? (
                <AdminNotice tone="warning">此账号历史身份待核验。请在班级核验流程中确认，不会在此转换为职工账号。</AdminNotice>
              ) : null}
              <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-3 [overflow-wrap:anywhere]">
                <TabsList
                  variant="line" aria-label="用户详情视图"
                  className="w-fit shrink-0 max-sm:grid max-sm:h-auto! max-sm:w-full max-sm:auto-rows-[2rem] max-sm:grid-cols-2 max-sm:items-stretch"
                >
                  <TabsTrigger value="profile">资料</TabsTrigger>
                  <TabsTrigger value="roles">角色与范围</TabsTrigger>
                  <TabsTrigger value="classes">班级关系</TabsTrigger>
                  <TabsTrigger value="operations">身份与操作</TabsTrigger>
                </TabsList>
                <TabsContent value="profile" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                  <dl className="grid grid-cols-1 gap-x-6 gap-y-3.5 rounded-[var(--radius)] border border-border bg-card p-4 text-sm sm:grid-cols-2">
                    <KvItem label="姓名">
                      <dd className={data.displayName ? 'font-medium text-foreground' : 'text-muted-foreground'}>
                        {data.displayName || '未填写'}
                      </dd>
                    </KvItem>
                    <KvItem label="创建时间">
                      <dd className="font-mono text-xs text-foreground tabular-nums">{formatAccountTime(data.createdAt)}</dd>
                    </KvItem>
                    <KvItem label="角色" wideGap>
                      <dd className="flex flex-wrap gap-1.5">
                        {activeRoleNames.length ? activeRoleNames.map((name) => (
                          <span key={name} className="inline-flex items-center rounded-[var(--radius)] border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground">{name}</span>
                        )) : <span className="text-xs text-muted-foreground">暂无有效角色</span>}
                      </dd>
                    </KvItem>
                    <KvItem label="班级关系">
                      <dd className={data.classes.length ? 'text-foreground' : 'text-muted-foreground'}>{accountClassLabel(data)}</dd>
                    </KvItem>
                    {data.learnerLogin ? (
                      <KvItem label="班级登录名" full>
                        <dd className="text-foreground">
                          {data.learnerLogin.username} · <span className="font-mono text-xs text-muted-foreground">{data.learnerLogin.classCode}</span>
                        </dd>
                      </KvItem>
                    ) : null}
                    <KvItem label="可访问模块" full wideGap>
                      <dd className="flex flex-wrap gap-1.5">
                        {data.modules.length ? data.modules.map((item) => (
                          <span key={item} className="inline-flex items-center rounded-[var(--radius)] border border-border bg-muted/30 px-2 py-0.5 text-xs text-foreground">
                            {moduleLabels[item] ?? '其它已授权模块'}
                          </span>
                        )) : <span className="text-foreground">个人账号</span>}
                      </dd>
                    </KvItem>
                  </dl>
                  {!action && (!scope || status === '启用' || status === '有效') ? (
                    <div className="grid gap-2 rounded-[var(--radius)] border border-border bg-muted/20 p-3.5">
                      <AccountPasswordRecord
                        key={`${id}:${canWrite}:${data.updatedAt}:${data.version}`}
                        kind={!scope && data.accountLifecycle === 'class_managed' ? 'learner' : 'account'}
                        id={id} token={token} workspaceId={data.cloudWorkspaceId ?? undefined}
                        heading={<><KeyRound className="size-3.5" aria-hidden="true" /><span>登录凭据</span></>}
                        onResetPassword={canReset ? () => setAction('password') : undefined}
                      />
                    </div>
                  ) : null}
                  {id === actorId ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-border bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground">
                      <span>本人密码可在此直接修改。</span>
                      <Button
                        id="account-self-password"
                        size="sm"
                        variant="outline"
                        type="button"
                        onClick={() => setSelfPasswordOpen(true)}
                      >
                        修改个人密码
                      </Button>
                    </div>
                  ) : null}
                </TabsContent>
                <TabsContent value="roles" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      {activeAssignments.length ? `已生效 ${activeAssignments.length} 项角色授权` : '角色授权'}
                    </span>
                    <Button size="sm" variant="outline" disabled={!canWrite || data.accountLifecycle === 'legacy_review'} onClick={() => setAction('grant')}>
                      授予角色
                    </Button>
                  </div>
                  {activeAssignments.length ? (
                    <ul className="divide-y divide-border rounded-[var(--radius)] border border-border bg-card">
                      {activeAssignments.map((item) => (
                        <li className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5" key={item.id}>
                          <div className="grid min-w-0 gap-0.5">
                            <span className="text-sm font-medium text-foreground">{item.role.name}</span>
                            <span className="text-xs text-muted-foreground">
                              {scopeLabels[item.scopeType]}
                              {item.scopeType === 'class' ? ` · ${data.classes.find((c) => c.id === item.scopeId)?.name ?? item.scopeId}` : ''}
                            </span>
                          </div>
                          <Button size="sm" variant="ghost" disabled={!canWrite} onClick={() => { setRevoking({ id: item.id, name: item.role.name }); setActionError(null); }}>
                            撤销
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="flex flex-1 items-center justify-center rounded-[var(--radius)] border border-border bg-card/50 text-sm text-muted-foreground">
                      此账号暂无有效角色
                    </div>
                  )}
                </TabsContent>
                <TabsContent value="classes" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden pt-1">
                  <AccountClassesTable classes={data.classes} />
                </TabsContent>
                <TabsContent value="operations" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-1">
                  <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 rounded-[var(--radius)] border border-border bg-card p-3.5 text-sm sm:grid-cols-2">
                    <KvItem label="身份关联">
                      <dd><span className={`admin-pill admin-pill-${data.oidcSubject ? 'success' : 'neutral'}`}>{data.oidcSubject ? '已关联' : '待关联'}</span></dd>
                    </KvItem>
                    <KvItem label="身份同步">
                      <dd className="text-foreground">
                        {data.sync?.message || (data.sync?.status === 'synced' ? '已同步' : data.sync?.status === 'failed' ? '同步失败，请处理下方操作' : data.sync ? '处理中或待核验' : '尚无同步记录')}
                      </dd>
                    </KvItem>
                    <KvItem label="用户编号" full><dd className="break-all font-mono text-xs text-muted-foreground">{data.id}</dd></KvItem>
                    {data.oidcSubject ? (
                      <KvItem label="身份编号" full><dd className="break-all font-mono text-xs text-muted-foreground">{data.oidcSubject}</dd></KvItem>
                    ) : null}
                  </dl>
                  {operations.length ? (
                    <div className="grid gap-2.5">
                      {operations.map((op) => (
                        <IdentityOperationPanel
                          automaticPassword={localOperations.some((i) => i.id === op.id)}
                          operation={op} key={op.id} token={token} writable={canWrite} onUpdate={received} onNotice={onNotice}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-[var(--radius)] border border-border/75 bg-muted/15 px-3.5 py-3 text-center text-xs text-muted-foreground">暂无身份操作</div>
                  )}
                  <section className="grid gap-2">
                    <h3 id={recentAuditHeading} className="text-xs font-semibold text-muted-foreground">针对此账号的近期操作</h3>
                    {data.lastAudit.length ? (
                      <ul aria-labelledby={recentAuditHeading} className="divide-y divide-border rounded-[var(--radius)] border border-border bg-card text-sm">
                        {data.lastAudit.map((item) => (
                          <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3.5 py-2.5" key={item.id}>
                            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                              <span className="font-medium text-foreground">{auditActionLabel(item.action)}</span>
                              <span className="break-all text-xs text-muted-foreground">操作者 {item.actor?.displayName || item.actor?.loginUsername || '未记录'}</span>
                            </span>
                            <time dateTime={item.createdAt} className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{formatAccountTime(item.createdAt)}</time>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="rounded-[var(--radius)] border border-border/75 bg-muted/15 px-3.5 py-3 text-center text-xs text-muted-foreground">暂无近期记录</div>
                    )}
                  </section>
                </TabsContent>
              </Tabs>
              {localOperations.length && tab !== 'operations' ? (
                <AdminNotice tone="info" actions={<Button size="sm" variant="outline" onClick={() => setTab('operations')}>查看操作进度</Button>}>
                  账号操作已受理，可在「身份与操作」查看进度。
                </AdminNotice>
              ) : null}
            </div>
          ) : null}
        </AccountDetailFrame>
      ) : null}
      {directAction && (!data || !canRunAction) ? (
        <AdminDialog
          open size="standard"
          title={action === 'password' ? '重置密码' : action === 'active' ? '启用账号' : action === 'disabled' ? '停用账号' : action === 'grant' ? '授予角色' : '编辑账号资料'}
          returnFocusId={returnFocusId} onOpenChange={(open) => { if (!open) onClose(); }}
          footer={<Button type="button" variant="outline" onClick={onClose}>关闭</Button>}
        >
          {error ? (
            <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void reload()}>重试加载</Button>}>{error}</AdminNotice>
          ) : !data ? <ContentActivity label="正在加载账号信息" /> : <AdminNotice tone="info">当前账号暂不可执行此操作。</AdminNotice>}
        </AdminDialog>
      ) : null}
      {action && data && canRunAction ? (
        <AccountActionDialog
          key={action} action={action} account={data} token={token} roles={roles}
          returnFocusId={directAction ? returnFocusId : undefined}
          onIntent={(opId) => rememberStoredOperationId(`platform-account-operations:${actorId}${workspaceId ? `:${workspaceId}` : ''}`, opId, 10)}
          onClose={() => { if (directAction) onClose(); else setAction(null); }}
          onOperationUpdate={received}
          onSaved={(operation) => {
            if (directAction) {
              onChanged();
              onNotice(operation ? '账号操作已受理，请查看结果。' : '账号资料与授权已保存。');
              onClose();
              return;
            }
            setAction(null);
            if (operation) { received(operation); setTab('operations'); }
            if (!operation || operationState(operation).tone !== 'success') { void reload(); onChanged(); }
            onNotice(operation ? '账号操作已受理，请查看结果。' : '账号资料与授权已保存。');
          }}
        />
      ) : null}
      {revoking && canWrite ? (
        <AdminDialog
          open title="撤销角色授权" pending={busy} onOpenChange={(open) => { if (!open) setRevoking(null); }}
          description={`确认撤销「${revoking.name}」角色？`}
          footer={
            <>
              <Button variant="outline" disabled={busy} onClick={() => setRevoking(null)}>取消</Button>
              <Button variant="destructive" disabled={busy} onClick={() => void revoke()}>确认撤销</Button>
            </>
          }
        >
          {data ? <p className="mb-3 break-words text-sm" aria-label="操作目标">{accountTargetLabel(data)}</p> : null}
          {actionError ? <AdminNotice tone="error">{actionError}</AdminNotice> : null}
        </AdminDialog>
      ) : null}
      {id === actorId ? (
        <AccountPasswordDialog
          key={actorId}
          open={selfPasswordOpen}
          onOpenChange={setSelfPasswordOpen}
          returnFocusId="account-self-password"
        />
      ) : null}
    </>
  );
}

const ACCOUNT_DIALOG_CLASS = [
  'h-[min(33rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

function AccountDetailFrame({ presentation, title, titleBadge, footer, onClose, children, returnFocusId }: {
  presentation: 'dialog' | 'page'; title: string; titleBadge?: ReactNode; footer: ReactNode;
  onClose: () => void; children: ReactNode; returnFocusId?: string;
}) {
  if (presentation === 'dialog') {
    return (
      <AdminDialog
        open title={title} titleBadge={titleBadge} size="wide"
        className={ACCOUNT_DIALOG_CLASS}
        returnFocusId={returnFocusId} onOpenChange={(open) => { if (!open) onClose(); }} footer={footer}
      >
        {children}
      </AdminDialog>
    );
  }
  return (
    <section className="admin-workbench-surface">
      <AdminPageHeader
        title={title}
        action={<>{titleBadge}<Button variant="outline" onClick={onClose}>返回用户列表</Button></>}
      />
      <div className="grid gap-4 pt-4">{children}</div>
    </section>
  );
}
