'use client';

import { AsyncContentState } from './shared/async-content-state';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink } from './shared/admin-route-link';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { fetchIdentityOperation, fetchPermissionCatalog, fetchPlatformAccount, fetchPlatformRole, grantAccountRole, moduleLabels, operationState, resetPlatformAccountPassword, retryIdentityOperation,
  revokeAccountRole, roleScopeTypes, scopeLabels, setPlatformAccountStatus, updatePlatformAccount,
  type AccountRoleInput, type IdentityOperation, type PlatformAccount, type PlatformAccountDetail, type PlatformAccountScope, type PlatformRole, type RoleScope } from '@/lib/platform-accounts-api';
import { AccountPasswordRecord } from './account-password-record';
import { IdentityOperationPanel } from './identity-operation-panel';
import { IdentityOperationReconcileDialog } from './identity-operation-reconcile-dialog';
import {
  PasswordResetFailureState,
  PasswordResetInputField,
  PasswordResetPendingState,
  PasswordResetSuccessHeader,
  validateCustomPassword,
} from './password-reset-controls';
import { accountClassLabel, accountDisplayUsername, accountStatusLabel, accountTargetLabel } from './platform-account-display';
import { auditActionLabel, formatAccountTime } from './platform-audit-display';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { useAccountDraft } from './use-account-draft';
import { useAdminData } from './use-admin-data';

export function accountRoleScopes(role: PlatformRole, account: Pick<PlatformAccount, 'cloudWorkspaceId' | 'accountLifecycle'>): RoleScope[] {
  if (role.key === 'learner' && account.accountLifecycle !== 'class_managed') return [];
  return roleScopeTypes(role).filter(scope => (role.key !== 'teacher' || scope !== 'platform') && (scope === 'platform' || Boolean(account.cloudWorkspaceId)));
}

function AccountRolePicker({ roles, account, classes, value, onChange, disabled = false }: {
  roles: PlatformRole[]; account: Pick<PlatformAccount, 'cloudWorkspaceId' | 'accountLifecycle'>; classes: PlatformAccountDetail['availableClasses'];
  value: AccountRoleInput | null; onChange: (value: AccountRoleInput | null) => void; disabled?: boolean;
}) {
  const offered = roles.filter(role => accountRoleScopes(role, account).length > 0);
  const current = offered.find(role => role.key === value?.roleKey);
  const scopes = current ? accountRoleScopes(current, account) : [];
  const targetClasses = classes;
  return <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 [&_label]:min-w-0 [&_[data-slot=select-trigger]]:w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"><label className="grid gap-1 text-sm">角色<Select value={value?.roleKey ?? ''} disabled={disabled} onValueChange={key => {
    const role = offered.find(item => item.key === key)!;
    const available = accountRoleScopes(role, account);
    const scopeType = available.includes('workspace') ? 'workspace' : available[0]!;
    onChange({ roleKey: key, scopeType, scopeId: scopeType === 'workspace' ? account.cloudWorkspaceId! : '', expectedRevision: role.revision });
  }}><SelectTrigger aria-label="授予角色" title={current?.name}><SelectValue placeholder="请选择角色" /></SelectTrigger><SelectContent position="popper" className="max-w-[min(28rem,calc(100vw-2rem))] [overflow-wrap:anywhere]">{offered.map(role => <SelectItem key={role.id} value={role.key}>{role.name}</SelectItem>)}</SelectContent></Select></label>
    {current && value ? <label className="grid gap-1 text-sm">授权范围<Select value={value.scopeType} disabled={disabled || scopes.length === 1 && scopes.includes(value.scopeType)} onValueChange={scope => onChange({ ...value, scopeType: scope as RoleScope, scopeId: scope === 'workspace' ? account.cloudWorkspaceId! : '' })}><SelectTrigger aria-label="授权范围"><SelectValue /></SelectTrigger><SelectContent>{scopes.map(scope => <SelectItem value={scope} key={scope}>{scopeLabels[scope]}</SelectItem>)}</SelectContent></Select></label> : null}
    {value?.scopeType === 'class' ? <label className="grid gap-1 text-sm sm:col-span-2">目标班级<Select value={value.scopeId} disabled={disabled} onValueChange={id => onChange({ ...value, scopeId: id })}><SelectTrigger aria-label="授权目标班级"><SelectValue placeholder="请选择班级" /></SelectTrigger><SelectContent position="popper" className="max-w-[min(28rem,calc(100vw-2rem))] [overflow-wrap:anywhere]">{targetClasses.map(item => <SelectItem value={item.id} key={item.id}>{item.name}{item.code ? ` · ${item.code}` : ''}</SelectItem>)}</SelectContent></Select>{!targetClasses.length ? <span className="text-xs text-muted-foreground">此账号暂无可授权的班级。</span> : null}</label> : null}
  </div>;
}

export type AccountAction = 'edit' | 'password' | 'active' | 'disabled' | 'grant';

export function PlatformAccountDetailDialog({ id, actorId, token, writable, roles, onClose, onChanged, onNotice, presentation = 'dialog',
  scope, initialAction, returnFocusId }: {
  presentation?: 'dialog' | 'page'; id: string; actorId: string; token: string; writable: boolean; roles: PlatformRole[]; onClose: () => void; onChanged: () => void; onNotice: (message: string) => void;
  scope?: PlatformAccountScope; initialAction?: AccountAction; returnFocusId?: string;
}) {
  const view = scope?.view;
  const workspaceId = scope?.workspaceId;
  const recentAuditHeading = useId();
  const loader = useCallback((base: string, value: string, signal: AbortSignal) => view
    ? fetchPlatformAccount(base, value, id, signal, { view, workspaceId })
    : fetchPlatformAccount(base, value, id, signal), [id, view, workspaceId]);
  const { data, error, reload } = useAdminData(loader);
  const canWrite = writable && !error;
  const [tab, setTab] = useState('profile');
  const [action, setAction] = useState<AccountAction | null>(initialAction ?? null);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localOperations, setLocalOperations] = useState<IdentityOperation[]>([]);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [id, token, canWrite]);
  useEffect(() => { if (!canWrite) { setAction(null); setRevoking(null); setLocalOperations([]); } }, [canWrite]);
  const operations = [...localOperations, ...(data?.operations ?? []).filter(item => !localOperations.some(own => own.id === item.id))];
  const status = data && accountStatusLabel(data);
  const directAction = Boolean(initialAction && action);
  const canEdit = canWrite && (!scope || status !== '待核验');
  const canChangeIdentity = canEdit && id !== actorId;
  const canReset = canChangeIdentity && (!scope || !data?.accessIssue && (status === '启用' || status === '有效'));
  const canEditStatus = canChangeIdentity && (!scope || data?.canChangeStatus !== false);
  const canRunAction = action === 'password' ? canReset : action === 'active' || action === 'disabled' ? canEditStatus : canEdit;
  function received(operation: IdentityOperation) {
    setLocalOperations(current => current.some(item => item.id === operation.id) ? current.map(item => item.id === operation.id ? operation : item) : [operation, ...current]);
    if (operationState(operation).tone === 'success') { void reload(); onChanged(); }
  }
  async function revoke() {
    if (!revoking || busy || !canWrite) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setActionError(null);
    try {
      await revokeAccountRole(resolveAdminApiBaseUrl(), token, revoking.id, controller.signal);
      if (!controller.signal.aborted) { setRevoking(null); void reload(); onChanged(); onNotice('角色授权已撤销。'); }
    } catch (failure) { if (!controller.signal.aborted) setActionError(failure instanceof Error ? failure.message : '撤销失败，请重试。'); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const hideDialogFrame = directAction || (presentation === 'dialog' && Boolean(action && data && canRunAction));
  return <>
    {!hideDialogFrame ? <AccountDetailFrame presentation={presentation} returnFocusId={returnFocusId} title={data ? accountDisplayUsername(data) : '用户详情'} onClose={onClose}>
      {error ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void reload()}>重试加载</Button>}>{error}</AdminNotice> : null}
      {!data && !error ? <ContentActivity label="正在加载用户详情" /> : data && !error ? <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2"><span className={`admin-pill admin-pill-${status === '启用' || status === '有效' ? 'success' : 'neutral'}`}>{status}</span><span className="text-sm">{data.assignments.filter(item => item.status === 'active').map(item => item.role.name).join('、') || '暂无有效角色'}</span></div>
        <p className="break-words text-sm">{accountClassLabel(data)}</p>
        {data.accountLifecycle === 'legacy_review' ? <AdminNotice tone="warning">此账号历史身份待核验。请在班级核验流程中确认，不会在此转换为职工账号。</AdminNotice> : null}
        <Tabs value={tab} onValueChange={setTab} className="min-w-0 [overflow-wrap:anywhere]">
          <TabsList variant="line" aria-label="用户详情视图" className="max-sm:grid max-sm:h-auto! max-sm:w-full max-sm:auto-rows-[2rem] max-sm:grid-cols-2 max-sm:items-stretch">
            <TabsTrigger value="profile">资料</TabsTrigger><TabsTrigger value="roles">角色与范围</TabsTrigger>
            <TabsTrigger value="classes">班级关系</TabsTrigger><TabsTrigger value="operations">身份与操作</TabsTrigger>
          </TabsList>
          <TabsContent value="profile" className="pt-3"><dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-3 text-sm sm:grid-cols-[7rem_minmax(0,1fr)]">
            <dt className="text-muted-foreground">姓名</dt><dd>{data.displayName || '未填写'}</dd>
            {data.learnerLogin ? <><dt className="text-muted-foreground">班级登录名</dt><dd>{data.learnerLogin.username} · <span className="font-mono">{data.learnerLogin.classCode}</span></dd></> : null}
            <dt className="text-muted-foreground">可访问模块</dt><dd>{data.modules.map(item => moduleLabels[item] ?? '其它已授权模块').join('、') || '个人账号'}</dd>
            <dt className="text-muted-foreground">创建时间</dt><dd className="font-mono text-xs">{formatAccountTime(data.createdAt)}</dd>
          </dl><div className="mt-4">{!action && (!scope || status === '启用' || status === '有效') ? <AccountPasswordRecord key={`${id}:${token}:${canWrite}:${data.updatedAt}:${data.version}`} kind={!scope && data.accountLifecycle === 'class_managed' ? 'learner' : 'account'} id={id} token={token} workspaceId={data.cloudWorkspaceId ?? undefined} /> : null}</div><details className="mt-4 text-xs"><summary className="cursor-pointer text-muted-foreground">内部标识</summary><p className="mt-2 break-all font-mono">用户编号 {data.id}</p></details><div className="mt-5 flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={!canEdit} onClick={() => setAction('edit')}>编辑资料</Button><Button size="sm" variant="outline" disabled={!canReset} onClick={() => setAction('password')}>重置密码</Button><Button size="sm" variant={data.status === 'active' ? 'destructive' : 'outline'} disabled={!canEditStatus} onClick={() => setAction(data.status === 'active' ? 'disabled' : 'active')}>{data.status === 'active' ? '停用账号' : '启用账号'}</Button></div>{id === actorId ? <div className="mt-3 grid justify-items-start gap-2"><p className="text-xs text-muted-foreground">本人密码请从个人账号修改；停用本人账号请由另一位有效管理员处理。</p><Button size="sm" variant="outline" asChild><AdminRouteLink href="/admin/account">前往个人账号</AdminRouteLink></Button></div> : null}</TabsContent>
          <TabsContent value="roles" className="pt-3"><div className="grid gap-3">{data.assignments.filter(item => item.status === 'active').map(item => <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3" key={item.id}><div className="grid gap-1"><span className="font-medium">{item.role.name}</span><span className="text-xs text-muted-foreground">{scopeLabels[item.scopeType]}{item.scopeType === 'class' ? ` · ${data.classes.find(classRow => classRow.id === item.scopeId)?.name ?? item.scopeId}` : ''}</span></div><Button size="sm" variant="ghost" disabled={!canWrite} onClick={() => { setRevoking({ id: item.id, name: item.role.name }); setActionError(null); }}>撤销</Button></div>)}
            {!data.assignments.some(item => item.status === 'active') ? <AsyncContentState variant="empty" title="此账号暂无有效角色。" /> : null}<Button className="justify-self-start" size="sm" disabled={!canWrite || data.accountLifecycle === 'legacy_review'} onClick={() => setAction('grant')}>授予角色</Button></div></TabsContent>
          <TabsContent value="classes" className="pt-3">{data.classes.length ? <ul className="grid gap-3">{data.classes.map(item => <li className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3 text-sm" key={item.id}><span>{item.name}<span className="ml-2 font-mono text-xs text-muted-foreground">{item.code}</span></span><span className="text-xs text-muted-foreground">{item.relation === 'teacher' ? '任课老师' : item.relation === 'learner' ? '所属学员' : '关联班级'}</span></li>)}</ul> : <p className="py-4 text-sm text-muted-foreground">此账号尚未关联班级。</p>}</TabsContent>
          <TabsContent value="operations" className="pt-3"><div className="grid gap-4"><dl className="grid grid-cols-[7rem_1fr] gap-2 text-sm"><dt className="text-muted-foreground">身份关联</dt><dd>{data.oidcSubject ? '已关联' : '待关联'}</dd><dt className="text-muted-foreground">身份同步</dt><dd>{data.sync?.message || (data.sync?.status === 'synced' ? '已同步' : data.sync?.status === 'failed' ? '同步失败，请处理下方操作' : data.sync ? '处理中或待核验' : '尚无同步记录')}</dd>
            {data.oidcSubject ? <><dt className="text-muted-foreground">身份编号</dt><dd className="break-all font-mono text-xs">{data.oidcSubject}</dd></> : null}</dl>
            {operations.length ? operations.map(operation => <IdentityOperationPanel automaticPassword={localOperations.some(item => item.id === operation.id)} operation={operation} key={operation.id} token={token} writable={canWrite} onUpdate={received} onNotice={onNotice} />) : <AsyncContentState variant="empty" title="暂无身份操作。" />}
            <section className="grid gap-3 border-t border-border pt-4">
              <h3 id={recentAuditHeading} className="text-sm font-semibold">针对此账号的近期操作</h3>
              {data.lastAudit.length ? <ul aria-labelledby={recentAuditHeading} className="grid gap-2 text-sm">
                {data.lastAudit.map(item => <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1" key={item.id}>
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span>{auditActionLabel(item.action)}</span>
                    <span className="break-all text-xs text-muted-foreground">操作者 {item.actor?.displayName || item.actor?.loginUsername || '未记录'}</span>
                  </span>
                  <time dateTime={item.createdAt} className="shrink-0 font-mono text-xs text-muted-foreground">{formatAccountTime(item.createdAt)}</time>
                </li>)}
              </ul> : <AsyncContentState variant="empty" title="暂无近期记录。" />}
            </section>
          </div></TabsContent>
        </Tabs>
        {localOperations.length && tab !== 'operations' ? <AdminNotice tone="info" actions={<Button size="sm" variant="outline" onClick={() => setTab('operations')}>查看操作进度</Button>}>本次账号操作已受理，完成后可在进度中查看账号密码或处理重试。</AdminNotice> : null}
      </div> : null}
    </AccountDetailFrame> : null}
    {directAction && (!data || !canRunAction) ? (
      <AdminDialog
        open
        size="standard"
        title={action === 'password' ? '重置密码' : action === 'active' ? '启用账号' : action === 'disabled' ? '停用账号' : action === 'grant' ? '授予角色' : '编辑账号资料'}
        returnFocusId={returnFocusId}
        onOpenChange={open => { if (!open) onClose(); }}
        footer={<Button type="button" variant="outline" onClick={onClose}>关闭</Button>}
      >
        {error ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void reload()}>重试加载</Button>}>{error}</AdminNotice>
          : !data ? <ContentActivity label="正在加载账号信息" />
            : <AdminNotice tone="info">当前账号暂不可执行此操作。</AdminNotice>}
      </AdminDialog>
    ) : null}
    {action && data && canRunAction ? <AccountActionDialog key={action} action={action} account={data} token={token} roles={roles}
      returnFocusId={directAction ? returnFocusId : undefined} onIntent={id => {
      try {
        const key = `platform-account-operations:${actorId}${workspaceId ? `:${workspaceId}` : ''}`;
        const stored: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
        const ids = Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : [];
        window.sessionStorage.setItem(key, JSON.stringify([id, ...ids.filter(item => item !== id)].slice(0, 10)));
      } catch { /* The server retains accepted operations if browser storage is blocked. */ }
    }} onClose={() => { if (directAction) onClose(); else setAction(null); }} onOperationUpdate={operation => {
      received(operation);
    }} onSaved={operation => {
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
    }} /> : null}
    {revoking && canWrite ? <AdminDialog open title="撤销角色授权" pending={busy} onOpenChange={open => { if (!open) setRevoking(null); }} description={`撤销“${revoking.name}”后相关权限立即收回。`}
      footer={<><Button variant="outline" disabled={busy} onClick={() => setRevoking(null)}>取消</Button><Button variant="destructive" disabled={busy} onClick={() => void revoke()}>确认撤销</Button></>}>{data ? <p className="mb-3 break-words text-sm" aria-label="操作目标">{accountTargetLabel(data)}</p> : null}{actionError ? <AdminNotice tone="error">{actionError}</AdminNotice> : null}</AdminDialog> : null}
  </>;
}

function AccountActionDialog({ action, account, token, roles, returnFocusId, onIntent, onClose, onOperationUpdate, onSaved }: {
  action: AccountAction; account: PlatformAccountDetail; token: string; roles: PlatformRole[]; returnFocusId?: string;
  onIntent: (id: string) => void; onClose: () => void; onOperationUpdate?: (operation: IdentityOperation) => void; onSaved: (operation?: IdentityOperation) => void;
}) {
  const [displayName, setDisplayName] = useState(account.displayName ?? '');
  const [password, setPassword] = useState('');
  const [passwordOperation, setPasswordOperation] = useState<IdentityOperation | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [poll, setPoll] = useState(0);
  const [confirmExternalDisabled, setConfirmExternalDisabled] = useState(false);
  const [grant, setGrant] = useState<AccountRoleInput | null>(null);
  const [confirmedGrant, setConfirmedGrant] = useState(false);
  const [roleReviews, setRoleReviews] = useState<Record<string, { role: PlatformRole; permissionLabels: string[] }>>({});
  const [staleRoleKeys, setStaleRoleKeys] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const operationId = useRef<string | null>(null);
  const operationUpdateRef = useRef(onOperationUpdate);
  operationUpdateRef.current = onOperationUpdate;
  useEffect(() => () => request.current?.abort(), []);
  const passwordError = action === 'password' ? validateCustomPassword(password) : null;
  const resetState = action === 'password' && passwordOperation ? operationState(passwordOperation) : null;
  const resetTerminal = resetState?.terminal ?? true;
  useEffect(() => {
    if (action !== 'password' || !passwordOperation || resetTerminal || busy || passwordOperation.errorCode || reconciling) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchIdentityOperation(resolveAdminApiBaseUrl(), token, passwordOperation.id, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          setPasswordOperation(result);
          operationUpdateRef.current?.(result);
          setPoll(value => value + 1);
        })
        .catch(failure => {
          if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '状态查询失败，请重试。');
        });
    }, 1500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [action, passwordOperation?.id, passwordOperation?.status, passwordOperation?.updatedAt, passwordOperation?.errorCode, resetTerminal, busy, reconciling, token, poll]);
  const dirty = displayName !== (account.displayName ?? '') || Boolean(password || grant || confirmExternalDisabled);
  const draft = useAccountDraft(dirty && (action === 'grant' || !operationId.current) && !passwordOperation, onClose);
  const locked = busy || Boolean(error && operationId.current && action !== 'grant');
  const offeredRoles = roles.map(role => roleReviews[role.key]?.role ?? role);
  const selectedRole = offeredRoles.find(role => role.key === grant?.roleKey);
  const reviewedRole = grant ? roleReviews[grant.roleKey] : null;
  const needsRoleReview = Boolean(grant && staleRoleKeys.includes(grant.roleKey));
  const validGrantScope = Boolean(grant && selectedRole && accountRoleScopes(selectedRole, account).includes(grant.scopeType)
    && (grant.scopeType === 'platform' ? grant.scopeId === '' : grant.scopeType === 'workspace' ? grant.scopeId === account.cloudWorkspaceId : account.availableClasses.some(item => item.id === grant.scopeId)));
  const externalDisabled = account.accessBlockReasons.includes('external_disabled');
  const ready = action === 'edit' ? Boolean(displayName.trim())
    : action === 'grant' ? confirmedGrant && validGrantScope && !needsRoleReview
    : action === 'active' && externalDisabled ? confirmExternalDisabled
    : action === 'password' ? !passwordError
    : true;
  const titles = { edit: '编辑账号资料', password: `重置密码 · ${accountDisplayUsername(account)}`, active: '启用账号', disabled: '停用账号', grant: '授予角色' };
  async function reviewGrantRole() {
    if (!grant || !selectedRole || busy) return;
    const controller = new AbortController(); request.current = controller;
    setBusy(true); setError(null); setConfirmedGrant(false);
    try {
      const base = resolveAdminApiBaseUrl();
      const [current, catalog] = await Promise.all([
        fetchPlatformRole(base, token, selectedRole.id, controller.signal),
        fetchPermissionCatalog(base, token, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      const permissionLabels = current.permissions.map(key => catalog.find(item => item.key === key)?.label ?? '其他已配置功能');
      setRoleReviews(previous => ({ ...previous, [current.key]: { role: current, permissionLabels } }));
      setStaleRoleKeys(previous => previous.filter(key => key !== current.key));
      setGrant(previous => previous?.roleKey === current.key ? { ...previous, expectedRevision: current.revision } : previous);
      operationId.current = null;
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '角色重新核对失败，请重试。');
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function refreshOrRetryPassword(kind: 'refresh' | 'retry') {
    if (!passwordOperation || busy || request.current) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    try {
      const base = resolveAdminApiBaseUrl();
      const result = kind === 'retry'
        ? await retryIdentityOperation(base, token, passwordOperation.id, controller.signal)
        : await fetchIdentityOperation(base, token, passwordOperation.id, controller.signal);
      if (!controller.signal.aborted) {
        setPasswordOperation(result);
        onOperationUpdate?.(result);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '操作失败，请重试。');
    } finally { if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (!ready || busy) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    operationId.current ??= crypto.randomUUID();
    if (action !== 'grant') onIntent(operationId.current);
    try {
      const base = resolveAdminApiBaseUrl();
      let operation: IdentityOperation | undefined;
      if (action === 'edit') {
        const updated = await updatePlatformAccount(base, token, account.id, { operationId: operationId.current, displayName: displayName.trim(), expectedVersion: account.version }, controller.signal);
        operation = updated.operations.find(item => item.id === operationId.current);
      }
      else if (action === 'grant') await grantAccountRole(base, token, account.id, grant!, controller.signal);
      else if (action === 'password') operation = await resetPlatformAccountPassword(base, token, account.id, { operationId: operationId.current, ...(password ? { password } : {}) }, controller.signal);
      else operation = await setPlatformAccountStatus(base, token, account.id, { operationId: operationId.current, status: action, ...(confirmExternalDisabled ? { confirmExternalDisabled: true } : {}) }, controller.signal);
      if (!controller.signal.aborted) {
        setPassword('');
        if (action === 'password' && operation) {
          setPasswordOperation(operation);
          onOperationUpdate?.(operation);
        } else {
          onSaved(operation);
        }
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (action === 'grant') {
          setConfirmedGrant(false);
          if (grant && (failure instanceof AdminApiError && failure.status === 409 || failure instanceof Error && /角色.*(?:变化|版本)|role_changed|revision/i.test(failure.message))) {
            setStaleRoleKeys(previous => previous.includes(grant!.roleKey) ? previous : [...previous, grant!.roleKey]);
          }
        }
        if (action !== 'grant') {
          try {
            const operation = await fetchIdentityOperation(resolveAdminApiBaseUrl(), token, operationId.current!, controller.signal);
            if (!controller.signal.aborted) {
              setPassword('');
              if (action === 'password') {
                setPasswordOperation(operation);
                onOperationUpdate?.(operation);
              } else {
                onSaved(operation);
              }
            }
            return;
          } catch (lookupFailure) {
            if (
              failure instanceof AdminApiError
              && failure.status >= 400
              && failure.status < 500
              && lookupFailure instanceof AdminApiError
              && lookupFailure.status === 404
            ) {
              operationId.current = null;
            }
          }
        }
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '操作未确认，请查询原操作或重试。');
      }
    }
    finally { if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  const changed = () => { operationId.current = null; setError(null); };

  if (action === 'password') {
    const canReadCredential = Boolean(passwordOperation?.credentialAvailable && passwordOperation.allowedActions.includes('credential'));
    return <><AdminDialog
      open
      size="standard"
      title={titles.password}
      pending={busy}
      returnFocusId={returnFocusId}
      onOpenChange={open => { if (!open) draft.close(); }}
      footer={passwordOperation
        ? <Button type="button" variant="outline" disabled={busy} onClick={onClose}>关闭</Button>
        : <><Button type="button" variant="outline" disabled={busy} onClick={draft.close}>取消</Button><Button type="submit" form="platform-account-action" disabled={busy || !ready}>{busy ? '正在重置…' : error && operationId.current ? '重试本次操作' : '确认重置'}</Button></>}
    >
      {passwordOperation && resetState ? (
        resetState.tone === 'success' ? (
          <div className="grid gap-3.5">
            <PasswordResetSuccessHeader timestamp={canReadCredential ? undefined : (passwordOperation.passwordSetAt ?? passwordOperation.updatedAt ?? passwordOperation.createdAt)} />
            {canReadCredential ? (
              <AccountPasswordRecord
                key={`${passwordOperation.id}:${token}`}
                kind="identity-operation"
                id={passwordOperation.id}
                token={token}
                automatic
                hideHeaderClose
              />
            ) : (
              <p className="text-sm text-muted-foreground">密码已重置，原会话已退出。当前账号无密码查看权限。</p>
            )}
          </div>
        ) : !resetState.terminal && !passwordOperation.errorCode ? (
          <div className="grid gap-3">
            {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
            <PasswordResetPendingState busy={busy} onRefresh={() => void refreshOrRetryPassword('refresh')} />
          </div>
        ) : (
          <>
            <PasswordResetFailureState
              message={error || passwordOperation.errorMessage || passwordOperation.message || '密码重置未完成，请重试。'}
              operationId={passwordOperation.id}
              actions={
                <>
                  {passwordOperation.status === 'failed' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setPasswordOperation(null);
                        operationId.current = null;
                        setError(null);
                      }}
                    >
                      重新输入
                    </Button>
                  ) : null}
                  {passwordOperation.retryable && passwordOperation.allowedActions.includes('retry') ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void refreshOrRetryPassword('retry')}>
                      重试
                    </Button>
                  ) : null}
                  {!resetState.terminal ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void refreshOrRetryPassword('refresh')}>
                      刷新状态
                    </Button>
                  ) : null}
                  {passwordOperation.allowedActions.includes('reconcile') ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setReconciling(true)}>
                      核验并继续
                    </Button>
                  ) : null}
                </>
              }
            />
            {reconciling && passwordOperation.allowedActions.includes('reconcile') ? (
              <IdentityOperationReconcileDialog
                key={`${passwordOperation.id}:${passwordOperation.reconciliation.expectedUpdatedAt}`}
                operation={passwordOperation}
                token={token}
                writable={!busy}
                onClose={() => setReconciling(false)}
                onComplete={value => {
                  setReconciling(false);
                  setPasswordOperation(value);
                  onOperationUpdate?.(value);
                }}
              />
            ) : null}
          </>
        )
      ) : (
        <form id="platform-account-action" className="grid gap-3.5" onSubmit={event => { event.preventDefault(); void submit(); }}>
          {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
          <PasswordResetInputField
            id="platform-reset-password"
            value={password}
            disabled={locked}
            error={passwordError}
            onChange={next => { setPassword(next); changed(); }}
          />
        </form>
      )}
    </AdminDialog>{draft.confirmation}</>;
  }

  return <><AdminDialog open title={titles[action]} pending={busy} returnFocusId={returnFocusId} onOpenChange={open => { if (!open) draft.close(); }} footer={<><Button variant="outline" disabled={busy} onClick={draft.close}>取消</Button><Button type="submit" form="platform-account-action" disabled={busy || !ready} variant={action === 'disabled' ? 'destructive' : 'default'}>{busy ? '正在处理…' : error && operationId.current && action !== 'grant' ? '重试本次操作' : '确认'}</Button></>}>
    <form id="platform-account-action" className="grid gap-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <p className="break-words text-sm" aria-label="操作目标">{accountTargetLabel(account)}</p>
      {error ? <AdminNotice tone="error" actions={action === 'grant' && needsRoleReview ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reviewGrantRole()}>重新核对角色</Button> : undefined}>{error}</AdminNotice> : null}
      {action === 'edit' ? <label className="grid gap-1 text-sm">姓名<Input aria-label="修改姓名" value={displayName} required maxLength={80} disabled={locked} onChange={event => { setDisplayName(event.target.value); changed(); }} /></label> : null}
      {action === 'active' ? <p className="text-sm">确认启用此账号？</p> : null}
      {action === 'active' && externalDisabled ? <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="确认外部停用恢复" checked={confirmExternalDisabled} disabled={locked} onCheckedChange={value => { setConfirmExternalDisabled(value === true); changed(); }} /><span>确认解除外部停用并恢复。</span></label> : null}
      {action === 'disabled' ? <p className="text-sm">停用后立即收回平台访问权，历史记录保留。</p> : null}
      {action === 'grant' ? <>
        <AccountRolePicker roles={offeredRoles} account={account} classes={account.availableClasses} value={grant} onChange={value => { setGrant(value); setConfirmedGrant(false); changed(); }} disabled={locked} />
        {needsRoleReview && !error ? <AdminNotice tone="warning" actions={<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reviewGrantRole()}>重新核对角色</Button>}>角色已变化，请重新读取当前功能与范围后确认。</AdminNotice> : null}
        {reviewedRole ? <section className="grid gap-2 border border-border p-3 text-sm" aria-label="当前授权角色核对">
          <h3 className="font-semibold">{reviewedRole.role.name} · 版本 <span className="font-mono">{reviewedRole.role.revision}</span></h3>
          <p>当前功能为{reviewedRole.permissionLabels.join('、') || '暂无功能'}。</p>
          <p>可用范围为{accountRoleScopes(reviewedRole.role, account).map(scope => scopeLabels[scope]).join('、') || '暂无适用于该账号的范围'}。</p>
          {needsRoleReview ? <p className="text-muted-foreground">当前摘要尚未重新核对，请再次读取最新角色。</p> : !validGrantScope ? <AdminNotice tone="warning">原授权范围已不适用于当前角色，请明确选择合法范围后再确认。</AdminNotice> : null}
        </section> : null}
        {grant ? <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="确认授权影响" checked={confirmedGrant} disabled={locked || needsRoleReview || !validGrantScope} onCheckedChange={value => setConfirmedGrant(value === true)} /><span>确认向 {account.learnerLogin?.username ?? account.loginUsername} 授予“{selectedRole?.name}”（{scopeLabels[grant.scopeType]}{grant.scopeType === 'class' ? ` · ${account.availableClasses.find(item => item.id === grant.scopeId)?.name ?? ''}` : ''}）。</span></label> : null}
      </> : null}
    </form>
  </AdminDialog>{draft.confirmation}</>;
}

export function PlatformAccountBatchDialog({ action, actorId, accounts, roles, token, onClose, onNotice }: {
  action: 'active' | 'disabled' | 'grant'; actorId: string; accounts: PlatformAccount[]; roles: PlatformRole[]; token: string; onClose: () => void; onNotice: (message: string) => void;
}) {
  const [grant, setGrant] = useState<AccountRoleInput | null>(null);
  const [started, setStarted] = useState(false);
  const [definitionChanged, setDefinitionChanged] = useState(false);
  const confirmedRole = useRef<PlatformRole | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, { operation?: IdentityOperation; error?: string; completed?: boolean }>>({});
  const operations = useRef(new Map(accounts.map(account => [account.id, crypto.randomUUID()])));
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const sameSpace = accounts.every(account => account.cloudWorkspaceId === accounts[0]?.cloudWorkspaceId);
  const roleAccount = { cloudWorkspaceId: sameSpace ? accounts[0]?.cloudWorkspaceId ?? null : null, accountLifecycle: accounts.every(account => account.accountLifecycle === 'class_managed') ? 'class_managed' as const : 'staff' as const };
  const offeredRoles = roles.filter(role => role.key !== 'learner' || roleAccount.accountLifecycle === 'class_managed').map(role => ({ ...role, availableScopes: role.availableScopes.filter(scope => scope !== 'class') }));
  const ready = action !== 'grant' || grant !== null && (grant.scopeType === 'platform' || Boolean(grant.scopeId));
  async function execute() {
    if (busy || !ready || definitionChanged) return;
    if (action === 'grant' && !confirmedRole.current) {
      const selectedRole = roles.find(role => role.key === grant?.roleKey);
      if (!selectedRole) return;
      confirmedRole.current = { ...selectedRole, permissions: [...selectedRole.permissions], availableScopes: [...selectedRole.availableScopes] };
    }
    const controller = new AbortController(); request.current = controller; setBusy(true); setStarted(true);
    for (const account of accounts) {
      if (controller.signal.aborted) break;
      if (results[account.id]?.operation || results[account.id]?.completed) continue;
      try {
        if (action !== 'grant' && account.id === actorId) throw new Error('不能在此启停本人账号，请由另一位有效管理员处理。');
        if (action === 'grant') {
          if (account.accountLifecycle === 'legacy_review') throw new Error('历史账号待核验，不能批量增加授权。');
          const currentRole = await fetchPlatformRole(resolveAdminApiBaseUrl(), token, confirmedRole.current!.id, controller.signal);
          if (controller.signal.aborted) break;
          if (!sameGrantRoleDefinition(confirmedRole.current!, currentRole)) {
            setDefinitionChanged(true);
            setResults(current => ({ ...current, [account.id]: { error: '角色定义已变化，此项尚未授权，请重新核对。' } }));
            break;
          }
          await grantAccountRole(resolveAdminApiBaseUrl(), token, account.id, { ...grant!, expectedRevision: currentRole.revision }, controller.signal);
          if (!controller.signal.aborted) setResults(current => ({ ...current, [account.id]: { completed: true } }));
        } else {
          const operation = await setPlatformAccountStatus(resolveAdminApiBaseUrl(), token, account.id, { operationId: operations.current.get(account.id)!, status: action }, controller.signal);
          if (!controller.signal.aborted) setResults(current => ({ ...current, [account.id]: { operation } }));
        }
      } catch (failure) { if (!controller.signal.aborted) setResults(current => ({ ...current, [account.id]: { error: failure instanceof Error ? failure.message : '操作未确认，请重试。' } })); }
    }
    if (!controller.signal.aborted) setBusy(false);
  }
  return <AdminDialog open title={action === 'grant' ? '批量授予角色' : action === 'disabled' ? '批量停用账号' : '批量启用账号'} size="wide" pending={busy} onOpenChange={open => { if (!open) onClose(); }}
    description={`已选 ${accounts.length} 个账号。`} footer={<><Button variant="outline" disabled={busy} onClick={onClose}>{definitionChanged ? '关闭并重新核对' : started ? '完成并关闭' : '取消'}</Button><Button disabled={busy || !ready || definitionChanged || started && !Object.values(results).some(result => result.error)} onClick={() => void execute()}>{busy ? '正在逐项处理…' : definitionChanged ? '需重新核对角色' : started ? '重试未完成项' : '确认执行'}</Button></>}>
    <div className="grid gap-4">{definitionChanged ? <AdminNotice tone="warning">角色定义已变化，后续未完成项尚未授权，请关闭后重新核对。</AdminNotice> : null}{action === 'grant' ? <AccountRolePicker roles={offeredRoles} account={roleAccount} classes={[]} value={grant} disabled={busy || started} onChange={setGrant} /> : <p className="text-sm">{action === 'disabled' ? '停用后立即收回平台访问权，历史记录保留。' : '将逐项启用所选账号。'}</p>}
      <ul className="grid gap-3">{accounts.map(account => <li key={account.id} className="grid gap-2 border-t border-border pt-3"><div className="flex flex-wrap justify-between gap-2 text-sm"><span className="min-w-0 flex-1 break-words" aria-label="操作目标">{accountTargetLabel(account)}</span><span>{results[account.id]?.completed ? '已授予' : results[account.id]?.error ? '未完成' : results[account.id]?.operation ? '已受理' : '待执行'}</span></div>
        {results[account.id]?.error ? <AdminNotice tone="error">{results[account.id].error}</AdminNotice> : null}
        {results[account.id]?.operation ? <IdentityOperationPanel operation={results[account.id].operation!} token={token} writable={!busy} onNotice={onNotice} onUpdate={operation => setResults(current => ({ ...current, [account.id]: { operation } }))} /> : null}</li>)}</ul>
    </div>
  </AdminDialog>;
}

function sameGrantRoleDefinition(confirmed: PlatformRole, current: PlatformRole) {
  return confirmed.key === current.key && confirmed.name === current.name && confirmed.description === current.description
    && [...confirmed.permissions].sort().join('\n') === [...current.permissions].sort().join('\n')
    && [...confirmed.availableScopes].sort().join('\n') === [...current.availableScopes].sort().join('\n');
}

function AccountDetailFrame({ presentation, title, onClose, children, returnFocusId }: { presentation: 'dialog' | 'page'; title: string; onClose: () => void; children: ReactNode; returnFocusId?: string }) {
  if (presentation === 'dialog') return <AdminDialog open title={title} size="wide" className="h-[min(42rem,calc(100dvh-5rem))] [&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0 [&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-y-auto" returnFocusId={returnFocusId} onOpenChange={open => { if (!open) onClose(); }} footer={<Button variant="outline" onClick={onClose}>关闭</Button>}>{children}</AdminDialog>;
  return <section className="admin-workbench-surface"><AdminPageHeader title={title} action={<Button variant="outline" onClick={onClose}>返回用户列表</Button>} /><div className="grid gap-4 pt-4">{children}</div></section>;
}
