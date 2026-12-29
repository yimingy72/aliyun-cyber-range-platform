'use client';

import { createClientUuid } from '@/lib/client-uuid';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import {
  fetchIdentityOperation,
  fetchPermissionCatalog,
  fetchPlatformRole,
  grantAccountRole,
  operationState,
  resetPlatformAccountPassword,
  retryIdentityOperation,
  roleScopeTypes,
  scopeLabels,
  setPlatformAccountStatus,
  updatePlatformAccount,
  type AccountRoleInput,
  type IdentityOperation,
  type PlatformAccount,
  type PlatformAccountDetail,
  type PlatformRole,
  type RoleScope,
} from '@/lib/platform-accounts-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { PasswordResetInputField, validateCustomPassword } from './password-reset-controls';
import { accountDisplayUsername, accountTargetLabel } from './platform-account-display';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { PasswordResetOperationView, useOperationPolling } from './shared/password-reset-operation-view';
import { useAbortController } from './shared/use-async-helpers';
import { useAccountDraft } from './use-account-draft';

export type AccountAction = 'edit' | 'password' | 'active' | 'disabled' | 'grant';

export function accountRoleScopes(role: PlatformRole, account: Pick<PlatformAccount, 'cloudWorkspaceId' | 'accountLifecycle'>): RoleScope[] {
  if (role.key === 'learner' && account.accountLifecycle !== 'class_managed') return [];
  return roleScopeTypes(role).filter(
    (scope) => (role.key !== 'teacher' || scope !== 'platform') && (scope === 'platform' || Boolean(account.cloudWorkspaceId)),
  );
}

function AccountRolePicker({
  roles,
  account,
  classes,
  value,
  onChange,
  disabled = false,
}: {
  roles: PlatformRole[];
  account: Pick<PlatformAccount, 'cloudWorkspaceId' | 'accountLifecycle'>;
  classes: PlatformAccountDetail['availableClasses'];
  value: AccountRoleInput | null;
  onChange: (value: AccountRoleInput | null) => void;
  disabled?: boolean;
}) {
  const offered = roles.filter((role) => accountRoleScopes(role, account).length > 0);
  const current = offered.find((role) => role.key === value?.roleKey);
  const scopes = current ? accountRoleScopes(current, account) : [];
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 [&_label]:min-w-0 [&_[data-slot=select-trigger]]:w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate">
      <label className="grid gap-1 text-sm">
        角色
        <Select
          value={value?.roleKey ?? ''}
          disabled={disabled}
          onValueChange={(key) => {
            const role = offered.find((item) => item.key === key)!;
            const available = accountRoleScopes(role, account);
            const scopeType = available.includes('workspace') ? 'workspace' : available[0]!;
            onChange({
              roleKey: key,
              scopeType,
              scopeId: scopeType === 'workspace' ? account.cloudWorkspaceId! : '',
              expectedRevision: role.revision,
            });
          }}
        >
          <SelectTrigger aria-label="授予角色" title={current?.name}><SelectValue placeholder="请选择角色" /></SelectTrigger>
          <SelectContent position="popper" className="max-w-[min(28rem,calc(100vw-2rem))] [overflow-wrap:anywhere]">
            {offered.map((role) => <SelectItem key={role.id} value={role.key}>{role.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </label>
      {current && value ? (
        <label className="grid gap-1 text-sm">
          授权范围
          <Select
            value={value.scopeType}
            disabled={disabled || (scopes.length === 1 && scopes.includes(value.scopeType))}
            onValueChange={(scope) =>
              onChange({ ...value, scopeType: scope as RoleScope, scopeId: scope === 'workspace' ? account.cloudWorkspaceId! : '' })
            }
          >
            <SelectTrigger aria-label="授权范围"><SelectValue /></SelectTrigger>
            <SelectContent>{scopes.map((scope) => <SelectItem value={scope} key={scope}>{scopeLabels[scope]}</SelectItem>)}</SelectContent>
          </Select>
        </label>
      ) : null}
      {value?.scopeType === 'class' ? (
        <label className="grid gap-1 text-sm sm:col-span-2">
          目标班级
          <Select value={value.scopeId} disabled={disabled} onValueChange={(id) => onChange({ ...value, scopeId: id })}>
            <SelectTrigger aria-label="授权目标班级"><SelectValue placeholder="请选择班级" /></SelectTrigger>
            <SelectContent position="popper" className="max-w-[min(28rem,calc(100vw-2rem))] [overflow-wrap:anywhere]">
              {classes.map((item) => <SelectItem value={item.id} key={item.id}>{item.name}{item.code ? ` · ${item.code}` : ''}</SelectItem>)}
            </SelectContent>
          </Select>
          {!classes.length ? <span className="text-xs text-muted-foreground">此账号暂无可授权的班级。</span> : null}
        </label>
      ) : null}
    </div>
  );
}

export function AccountActionDialog({
  action,
  account,
  token,
  roles,
  returnFocusId,
  onIntent,
  onClose,
  onOperationUpdate,
  onSaved,
}: {
  action: AccountAction;
  account: PlatformAccountDetail;
  token: string;
  roles: PlatformRole[];
  returnFocusId?: string;
  onIntent: (id: string) => void;
  onClose: () => void;
  onOperationUpdate?: (operation: IdentityOperation) => void;
  onSaved: (operation?: IdentityOperation) => void;
}) {
  const [displayName, setDisplayName] = useState(account.displayName ?? '');
  const [password, setPassword] = useState('');
  const [passwordOperation, setPasswordOperation] = useState<IdentityOperation | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [confirmExternalDisabled, setConfirmExternalDisabled] = useState(false);
  const [grant, setGrant] = useState<AccountRoleInput | null>(null);
  const [confirmedGrant, setConfirmedGrant] = useState(false);
  const [roleReviews, setRoleReviews] = useState<Record<string, { role: PlatformRole; permissionLabels: string[] }>>({});
  const [staleRoleKeys, setStaleRoleKeys] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { controllerRef: actionControllerRef, nextSignal: nextActionSignal, clear: clearActionController } = useAbortController();
  const operationId = useRef<string | null>(null);

  const passwordError = action === 'password' ? validateCustomPassword(password) : null;
  const resetTerminal = action === 'password' && passwordOperation ? operationState(passwordOperation).terminal : true;
  useOperationPolling(
    action === 'password' && Boolean(passwordOperation) && !resetTerminal && !busy && !passwordOperation?.errorCode && !reconciling,
    passwordOperation ? `${passwordOperation.id}:${passwordOperation.status}:${passwordOperation.updatedAt ?? ''}` : null,
    (signal) => fetchIdentityOperation(resolveAdminApiBaseUrl(), token, passwordOperation!.id, signal),
    (result) => {
      setPasswordOperation(result);
      onOperationUpdate?.(result);
    },
    (failure) => setError(getErrorMessage(failure, '状态查询失败，请重试。')),
  );

  const dirty = displayName !== (account.displayName ?? '') || Boolean(password || grant || confirmExternalDisabled);
  const draft = useAccountDraft(dirty && (action === 'grant' || !operationId.current) && !passwordOperation, onClose);
  const locked = busy || Boolean(error && operationId.current && action !== 'grant');
  const offeredRoles = roles.map((role) => roleReviews[role.key]?.role ?? role);
  const selectedRole = offeredRoles.find((role) => role.key === grant?.roleKey);
  const reviewedRole = grant ? roleReviews[grant.roleKey] : null;
  const needsRoleReview = Boolean(grant && staleRoleKeys.includes(grant.roleKey));
  const validGrantScope = Boolean(
    grant && selectedRole && accountRoleScopes(selectedRole, account).includes(grant.scopeType)
      && (grant.scopeType === 'platform'
        ? grant.scopeId === ''
        : grant.scopeType === 'workspace'
          ? grant.scopeId === account.cloudWorkspaceId
          : account.availableClasses.some((item) => item.id === grant.scopeId)),
  );
  const externalDisabled = account.accessBlockReasons.includes('external_disabled');
  const ready =
    action === 'edit' ? Boolean(displayName.trim())
    : action === 'grant' ? confirmedGrant && validGrantScope && !needsRoleReview
    : action === 'active' && externalDisabled ? confirmExternalDisabled
    : action === 'password' ? !passwordError
    : true;
  const titles = {
    edit: '编辑账号资料',
    password: `重置密码 · ${accountDisplayUsername(account)}`,
    active: '启用账号',
    disabled: '停用账号',
    grant: '授予角色',
  };

  async function reviewGrantRole() {
    if (!grant || !selectedRole || busy) return;
    const controller = nextActionSignal();
    setBusy(true);
    setError(null);
    setConfirmedGrant(false);
    try {
      const base = resolveAdminApiBaseUrl();
      const [current, catalog] = await Promise.all([
        fetchPlatformRole(base, token, selectedRole.id, controller.signal),
        fetchPermissionCatalog(base, token, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      const permissionLabels = current.permissions.map((key) => catalog.find((item) => item.key === key)?.label ?? '其他已配置功能');
      setRoleReviews((prev) => ({ ...prev, [current.key]: { role: current, permissionLabels } }));
      setStaleRoleKeys((prev) => prev.filter((key) => key !== current.key));
      setGrant((prev) => (prev?.roleKey === current.key ? { ...prev, expectedRevision: current.revision } : prev));
      operationId.current = null;
    } catch (failure) {
      if (!controller.signal.aborted) setError(getErrorMessage(failure, '角色重新核对失败，请重试。'));
    } finally {
      clearActionController(controller);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function refreshOrRetryPassword(kind: 'refresh' | 'retry') {
    if (!passwordOperation || busy || actionControllerRef.current) return;
    const controller = nextActionSignal();
    setBusy(true);
    setError(null);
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
      if (!controller.signal.aborted) setError(getErrorMessage(failure, '操作失败，请重试。'));
    } finally {
      clearActionController(controller);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function submit() {
    if (!ready || busy) return;
    const controller = nextActionSignal();
    setBusy(true);
    setError(null);
    operationId.current ??= createClientUuid();
    if (action !== 'grant') onIntent(operationId.current);
    const acceptOperation = (op?: IdentityOperation) => {
      setPassword('');
      if (action === 'password' && op) {
        setPasswordOperation(op);
        onOperationUpdate?.(op);
      } else {
        onSaved(op);
      }
    };
    try {
      const base = resolveAdminApiBaseUrl();
      let operation: IdentityOperation | undefined;
      if (action === 'edit') {
        const updated = await updatePlatformAccount(
          base,
          token,
          account.id,
          { operationId: operationId.current, displayName: displayName.trim(), expectedVersion: account.version },
          controller.signal,
        );
        operation = updated.operations.find((item) => item.id === operationId.current);
      } else if (action === 'grant') {
        await grantAccountRole(base, token, account.id, grant!, controller.signal);
      } else if (action === 'password') {
        operation = await resetPlatformAccountPassword(
          base,
          token,
          account.id,
          { operationId: operationId.current, ...(password ? { password } : {}) },
          controller.signal,
        );
      } else {
        operation = await setPlatformAccountStatus(
          base,
          token,
          account.id,
          { operationId: operationId.current, status: action, ...(confirmExternalDisabled ? { confirmExternalDisabled: true } : {}) },
          controller.signal,
        );
      }
      if (!controller.signal.aborted) acceptOperation(operation);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (action === 'grant') {
          setConfirmedGrant(false);
          if (
            grant
            && (
              (failure instanceof AdminApiError && failure.status === 409)
              || (failure instanceof Error && /角色.*(?:变化|版本)|role_changed|revision/i.test(failure.message))
            )
          ) {
            setStaleRoleKeys((prev) => (prev.includes(grant.roleKey) ? prev : [...prev, grant.roleKey]));
          }
        } else {
          try {
            const operation = await fetchIdentityOperation(resolveAdminApiBaseUrl(), token, operationId.current!, controller.signal);
            if (!controller.signal.aborted) acceptOperation(operation);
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
        if (!controller.signal.aborted) setError(getErrorMessage(failure, '操作未确认，请查询原操作或重试。'));
      }
    } finally {
      clearActionController(controller);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const changed = () => {
    operationId.current = null;
    setError(null);
  };

  if (action === 'password') {
    return (
      <>
        <AdminDialog
          open
          size="standard"
          title={titles.password}
          pending={busy}
          returnFocusId={returnFocusId}
          onOpenChange={(open) => { if (!open) draft.close(); }}
          footer={
            passwordOperation ? (
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>关闭</Button>
            ) : (
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={draft.close}>取消</Button>
                <Button type="submit" form="platform-account-action" disabled={busy || !ready}>
                  {busy ? '正在重置…' : error && operationId.current ? '重试本次操作' : '确认重置'}
                </Button>
              </>
            )
          }
        >
          {passwordOperation ? (
            <PasswordResetOperationView
              operation={passwordOperation}
              token={token}
              kind="identity-operation"
              busy={busy}
              error={error}
              reconciling={reconciling}
              noPermissionMessage="密码已重置，原会话已退出。当前账号无密码查看权限。"
              onReconcilingChange={setReconciling}
              onRestart={() => {
                setPasswordOperation(null);
                operationId.current = null;
                setError(null);
              }}
              onRefresh={() => void refreshOrRetryPassword('refresh')}
              onRetry={() => void refreshOrRetryPassword('retry')}
              onReconcileComplete={(value) => {
                setReconciling(false);
                setPasswordOperation(value);
                onOperationUpdate?.(value);
              }}
            />
          ) : (
            <form id="platform-account-action" className="grid gap-3.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
              {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
              <PasswordResetInputField
                id="platform-reset-password"
                value={password}
                disabled={locked}
                error={passwordError}
                onChange={(next) => {
                  setPassword(next);
                  changed();
                }}
              />
            </form>
          )}
        </AdminDialog>
        {draft.confirmation}
      </>
    );
  }

  const grantClassSuffix = grant?.scopeType === 'class'
    ? ` · ${account.availableClasses.find((item) => item.id === grant.scopeId)?.name ?? ''}`
    : '';

  return (
    <>
      <AdminDialog
        open
        title={titles[action]}
        pending={busy}
        returnFocusId={returnFocusId}
        onOpenChange={(open) => { if (!open) draft.close(); }}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={draft.close}>取消</Button>
            <Button type="submit" form="platform-account-action" disabled={busy || !ready} variant={action === 'disabled' ? 'destructive' : 'default'}>
              {busy ? '正在处理…' : error && operationId.current && action !== 'grant' ? '重试本次操作' : '确认'}
            </Button>
          </>
        }
      >
        <form id="platform-account-action" className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="break-words text-sm" aria-label="操作目标">{accountTargetLabel(account)}</p>
          {error ? (
            <AdminNotice
              tone="error"
              actions={
                action === 'grant' && needsRoleReview ? (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reviewGrantRole()}>
                    重新核对角色
                  </Button>
                ) : undefined
              }
            >
              {error}
            </AdminNotice>
          ) : null}
          {action === 'edit' ? (
            <label className="grid gap-1 text-sm">
              姓名
              <Input
                aria-label="修改姓名"
                value={displayName}
                required
                maxLength={80}
                disabled={locked}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  changed();
                }}
              />
            </label>
          ) : null}
          {action === 'active' ? <p className="text-sm">确认启用此账号？</p> : null}
          {action === 'active' && externalDisabled ? (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                aria-label="确认外部停用恢复"
                checked={confirmExternalDisabled}
                disabled={locked}
                onCheckedChange={(v) => {
                  setConfirmExternalDisabled(v === true);
                  changed();
                }}
              />
              <span>确认解除外部停用并恢复。</span>
            </label>
          ) : null}
          {action === 'disabled' ? <p className="text-sm">确认停用该账号？历史记录保留。</p> : null}
          {action === 'grant' ? (
            <>
              <AccountRolePicker
                roles={offeredRoles}
                account={account}
                classes={account.availableClasses}
                value={grant}
                onChange={(value) => {
                  setGrant(value);
                  setConfirmedGrant(false);
                  changed();
                }}
                disabled={locked}
              />
              {needsRoleReview && !error ? (
                <AdminNotice
                  tone="warning"
                  actions={
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void reviewGrantRole()}>
                      重新核对角色
                    </Button>
                  }
                >
                  角色已变化，请重新读取当前功能与范围后确认。
                </AdminNotice>
              ) : null}
              {reviewedRole ? (
                <section className="grid gap-2 border border-border p-3 text-sm" aria-label="当前授权角色核对">
                  <h3 className="font-semibold">{reviewedRole.role.name}</h3>
                  <p>当前功能为{reviewedRole.permissionLabels.join('、') || '暂无功能'}。</p>
                  <p>
                    可用范围为{accountRoleScopes(reviewedRole.role, account).map((s) => scopeLabels[s]).join('、') || '暂无适用于该账号的范围'}。
                  </p>
                  {needsRoleReview ? (
                    <p className="text-muted-foreground">当前摘要尚未重新核对，请再次读取最新角色。</p>
                  ) : !validGrantScope ? (
                    <AdminNotice tone="warning">原授权范围已不适用于当前角色，请明确选择合法范围后再确认。</AdminNotice>
                  ) : null}
                </section>
              ) : null}
              {grant ? (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    aria-label="确认授权影响"
                    checked={confirmedGrant}
                    disabled={locked || needsRoleReview || !validGrantScope}
                    onCheckedChange={(v) => setConfirmedGrant(v === true)}
                  />
                  <span>
                    确认向 {account.learnerLogin?.username ?? account.loginUsername} 授予“{selectedRole?.name}”（{scopeLabels[grant.scopeType]}{grantClassSuffix}）。
                  </span>
                </label>
              ) : null}
            </>
          ) : null}
        </form>
      </AdminDialog>
      {draft.confirmation}
    </>
  );
}
