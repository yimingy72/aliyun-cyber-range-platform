'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import {
  fetchPermissionCatalog,
  fetchPlatformAccount,
  permissionCatalogCacheKey,
  roleScopeTypes,
  updatePlatformAccount,
  updatePlatformAccountAccess,
  type AccountRoleInput,
  type PermissionItem,
  type PlatformAccountDetail,
  type PlatformAccountScope,
  type PlatformRole,
} from '@/lib/platform-accounts-api';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { accountDisplayUsername } from './platform-account-display';
import { formatAccountTime } from './platform-audit-display';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';
import { PermissionCategoryTabs } from './shared/permission-category-tabs';
import { useAccountDraft } from './use-account-draft';
import { useAdminData } from './use-admin-data';

const CORE_SELF_PERMISSIONS = new Set([
  'module.workbench.access',
  'platform.settings.manage',
  'iam.user.read',
  'iam.role.assign',
  'iam.user.provision',
  'iam.user.disable',
]);

const ROLE_ORDER = ['platform_admin', 'teacher', 'range_author', 'range_admin', 'teaching_admin'];
const USERNAME_PATTERN = /^[a-z0-9._@-]{1,64}$/;

function defaultScopeForRole(role: PlatformRole, account: PlatformAccountDetail): AccountRoleInput | null {
  const scopes = roleScopeTypes(role);
  if (role.key === 'platform_admin' && scopes.includes('platform')) {
    return { roleKey: role.key, scopeType: 'platform', scopeId: '', expectedRevision: role.revision };
  }
  if (role.key === 'teacher') {
    if (account.cloudWorkspaceId && scopes.includes('workspace')) {
      return { roleKey: role.key, scopeType: 'workspace', scopeId: account.cloudWorkspaceId, expectedRevision: role.revision };
    }
    return null;
  }
  if (account.cloudWorkspaceId && scopes.includes('workspace')) {
    return { roleKey: role.key, scopeType: 'workspace', scopeId: account.cloudWorkspaceId, expectedRevision: role.revision };
  }
  if (scopes.includes('platform')) {
    return { roleKey: role.key, scopeType: 'platform', scopeId: '', expectedRevision: role.revision };
  }
  return null;
}

function serializeRoles(items: readonly AccountRoleInput[]) {
  return [...items]
    .map((item) => `${item.roleKey}:${item.scopeType}:${item.scopeId}`)
    .sort()
    .join('|');
}

function serializeOverrides(grants: ReadonlySet<string>, denies: ReadonlySet<string>) {
  const entries = [
    ...[...grants].map((permission) => `g:${permission}`),
    ...[...denies].map((permission) => `d:${permission}`),
  ];
  return entries.sort().join('|');
}

function classStatus(expiresAt?: string | null) {
  if (!expiresAt) return { label: '有效', tone: 'success' as const };
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now()) return { label: '有效', tone: 'success' as const };
  return { label: '已过期', tone: 'neutral' as const };
}

export function PlatformAccountEditDialog({
  id,
  initialUsername,
  actorId,
  token,
  roles,
  scope,
  returnFocusId,
  onClose,
  onSaved,
}: {
  id: string;
  initialUsername?: string;
  actorId: string;
  token: string;
  roles: PlatformRole[];
  scope?: PlatformAccountScope;
  returnFocusId?: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const cache = useAdminScreenCache();
  const view = scope?.view;
  const workspaceId = scope?.workspaceId;
  const loader = useCallback(async (base: string, authToken: string, signal: AbortSignal) => {
    const [account, catalog] = await Promise.all([
      view
        ? fetchPlatformAccount(base, authToken, id, signal, { view, workspaceId })
        : fetchPlatformAccount(base, authToken, id, signal),
      cache
        ? cache.load(base, authToken, permissionCatalogCacheKey, () => fetchPermissionCatalog(base, authToken))
        : fetchPermissionCatalog(base, authToken, signal),
    ]);
    return { account, catalog };
  }, [cache, id, view, workspaceId]);
  const { data, error, reload } = useAdminData(loader);

  const [tab, setTab] = useState<'basic' | 'access' | 'classes'>('basic');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [draftRoles, setDraftRoles] = useState<AccountRoleInput[]>([]);
  const [grantOverrides, setGrantOverrides] = useState<Set<string>>(() => new Set());
  const [denyOverrides, setDenyOverrides] = useState<Set<string>>(() => new Set());
  const [committedBasic, setCommittedBasic] = useState<{ username: string; displayName: string; version?: number } | null>(null);
  const [initializedFor, setInitializedFor] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const profileOpIdRef = useRef<string | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);

  const account = data?.account ?? null;
  const catalog: PermissionItem[] = data?.catalog ?? [];

  const baseline = useMemo(() => {
    if (!account) return null;
    const baseRoles: AccountRoleInput[] = account.assignments
      .filter((item) => item.status === 'active')
      .map((item) => ({
        roleKey: item.role.key,
        scopeType: item.scopeType,
        scopeId: item.scopeId,
        expectedRevision: item.role.revision,
      }));
    const baseGrants = new Set(
      (account.permissionOverrides ?? []).filter((item) => item.effect === 'grant').map((item) => item.permission),
    );
    const baseDenies = new Set(
      (account.permissionOverrides ?? []).filter((item) => item.effect === 'deny').map((item) => item.permission),
    );
    return {
      username: committedBasic?.username ?? account.loginUsername,
      displayName: committedBasic?.displayName ?? (account.displayName ?? ''),
      version: committedBasic?.version ?? account.version,
      roles: baseRoles,
      grants: baseGrants,
      denies: baseDenies,
    };
  }, [account, committedBasic]);

  useEffect(() => {
    if (!account || !baseline) return;
    const key = `${account.id}:${account.version ?? 0}:${account.updatedAt ?? ''}`;
    if (initializedFor === key) return;
    setUsername(baseline.username);
    setDisplayName(baseline.displayName);
    setDraftRoles(baseline.roles);
    setGrantOverrides(new Set(baseline.grants));
    setDenyOverrides(new Set(baseline.denies));
    setInitializedFor(key);
    profileOpIdRef.current = null;
  }, [account, baseline, initializedFor]);

  const roleCatalog = useMemo(() => {
    const filtered = roles.filter((role) => role.key !== 'learner');
    return [...filtered].sort((left, right) => {
      const leftIdx = ROLE_ORDER.indexOf(left.key);
      const rightIdx = ROLE_ORDER.indexOf(right.key);
      if (leftIdx !== -1 && rightIdx !== -1) return leftIdx - rightIdx;
      if (leftIdx !== -1) return -1;
      if (rightIdx !== -1) return 1;
      if (left.preset !== right.preset) return left.preset ? -1 : 1;
      return left.name.localeCompare(right.name, 'zh-CN');
    });
  }, [roles]);

  const roleByKey = useMemo(() => new Map(roles.map((role) => [role.key, role])), [roles]);

  const inheritedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const assignment of draftRoles) {
      const role = roleByKey.get(assignment.roleKey);
      if (role) {
        for (const perm of role.permissions) set.add(perm);
      } else if (account) {
        const fromAccount = account.assignments.find((item) => item.role.key === assignment.roleKey)?.role;
        for (const perm of fromAccount?.permissions ?? []) set.add(perm);
      }
    }
    return set;
  }, [account, draftRoles, roleByKey]);

  const effectiveSelected = useMemo(() => {
    const set = new Set<string>(inheritedKeys);
    for (const perm of grantOverrides) set.add(perm);
    for (const perm of denyOverrides) set.delete(perm);
    return [...set];
  }, [denyOverrides, grantOverrides, inheritedKeys]);

  const isSelf = id === actorId;
  const canEditUsername = account?.accountLifecycle === 'staff';
  const trimmedUsername = username.trim().toLowerCase();
  const trimmedDisplayName = displayName.trim();
  const usernameInvalid = canEditUsername && (!trimmedUsername || !USERNAME_PATTERN.test(trimmedUsername));
  const displayNameInvalid = !trimmedDisplayName;

  const basicDirty = Boolean(
    baseline && (
      (canEditUsername && trimmedUsername !== baseline.username.toLowerCase())
      || trimmedDisplayName !== baseline.displayName
    ),
  );
  const rolesDirty = Boolean(
    baseline && serializeRoles(draftRoles) !== serializeRoles(baseline.roles),
  );
  const overridesDirty = Boolean(
    baseline && serializeOverrides(grantOverrides, denyOverrides) !== serializeOverrides(baseline.grants, baseline.denies),
  );
  const accessDirty = rolesDirty || overridesDirty;
  const dirty = basicDirty || accessDirty;

  const draft = useAccountDraft(dirty, onClose);
  const canSave = Boolean(account && dirty && !busy && (!basicDirty || (!usernameInvalid && !displayNameInvalid)));

  function toggleRole(role: PlatformRole) {
    if (!account || busy) return;
    if (isSelf && role.key === 'platform_admin') return;
    setSubmitError(null);
    const hasRole = draftRoles.some((item) => item.roleKey === role.key);
    if (hasRole) {
      setDraftRoles((current) => current.filter((item) => item.roleKey !== role.key));
      return;
    }
    const nextAssignment = defaultScopeForRole(role, account);
    if (!nextAssignment) return;
    setDraftRoles((current) => [...current, nextAssignment]);
  }

  function applyPermissionChanges(keys: string[], checked: boolean) {
    setSubmitError(null);
    setGrantOverrides((prevGrants) => {
      const next = new Set(prevGrants);
      for (const key of keys) {
        if (isSelf && CORE_SELF_PERMISSIONS.has(key)) continue;
        if (checked) {
          if (!inheritedKeys.has(key)) next.add(key);
        } else {
          next.delete(key);
        }
      }
      return next;
    });
    setDenyOverrides((prevDenies) => {
      const next = new Set(prevDenies);
      for (const key of keys) {
        if (isSelf && CORE_SELF_PERMISSIONS.has(key)) continue;
        if (checked) {
          next.delete(key);
        } else if (inheritedKeys.has(key)) {
          next.add(key);
        }
      }
      return next;
    });
  }

  async function save() {
    if (!account || !canSave) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setSubmitError(null);
    const base = resolveAdminApiBaseUrl();
    try {
      if (basicDirty) {
        profileOpIdRef.current ??= createClientUuid();
        const currentBaselineUsername = baseline?.username ?? account.loginUsername;
        const currentVersion = baseline?.version ?? account.version;
        const payload: { username?: string; displayName: string; expectedVersion?: number; operationId: string } = {
          operationId: profileOpIdRef.current,
          displayName: trimmedDisplayName,
          expectedVersion: currentVersion,
          ...(canEditUsername && trimmedUsername !== currentBaselineUsername.toLowerCase() ? { username: trimmedUsername } : {}),
        };
        const updated = await updatePlatformAccount(base, token, account.id, payload, controller.signal);
        profileOpIdRef.current = null;
        if (!controller.signal.aborted) {
          const nextUsername = updated?.loginUsername ?? trimmedUsername;
          const nextDisplayName = updated?.displayName ?? trimmedDisplayName;
          const nextVersion = updated?.version ?? (currentVersion !== undefined ? currentVersion + 1 : undefined);
          setCommittedBasic({ username: nextUsername, displayName: nextDisplayName, version: nextVersion });
          setUsername(nextUsername);
          setDisplayName(nextDisplayName);
        }
      }
      if (accessDirty) {
        const normalizedOverrides: Array<{ permission: string; effect: 'grant' | 'deny' }> = [];
        for (const perm of grantOverrides) {
          if (!inheritedKeys.has(perm)) normalizedOverrides.push({ permission: perm, effect: 'grant' });
        }
        for (const perm of denyOverrides) {
          if (inheritedKeys.has(perm)) normalizedOverrides.push({ permission: perm, effect: 'deny' });
        }
        await updatePlatformAccountAccess(base, token, account.id, {
          ...(rolesDirty ? { roles: draftRoles } : {}),
          permissionOverrides: normalizedOverrides,
        }, controller.signal);
      }
      if (!controller.signal.aborted) {
        onSaved('账号修改已保存。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        profileOpIdRef.current = null;
        setSubmitError(failure instanceof Error ? failure.message : '保存失败，请重试。');
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const titleName = account ? accountDisplayUsername(account) : initialUsername;
  const dialogTitle = titleName ? `编辑用户 · ${titleName}` : '编辑用户';
  const hasPlatformAdmin = draftRoles.some((item) => item.roleKey === 'platform_admin');
  const visibleRoles = hasPlatformAdmin
    ? roleCatalog.filter((role) => role.key === 'platform_admin' || draftRoles.some((item) => item.roleKey === role.key))
    : roleCatalog;

  return (
    <>
      <AdminDialog
        open
        size="wide"
        title={dialogTitle}
        pending={busy}
        returnFocusId={returnFocusId}
        className="h-[min(44rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)] [&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0 [&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden"
        onOpenChange={(open) => { if (!open) draft.close(); }}
        footer={(
          <>
            <Button type="button" variant="outline" disabled={busy} onClick={draft.close}>取消</Button>
            <Button type="button" disabled={!canSave} onClick={() => void save()}>{busy ? '正在保存…' : '保存'}</Button>
          </>
        )}
      >
        {error ? (
          <div className="flex flex-1 items-start">
            <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void reload()}>重试</Button>}>
              {error}
            </AdminNotice>
          </div>
        ) : !account ? (
          <div className="flex flex-1 items-center justify-center">
            <ContentActivity label="正在加载账号信息" />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {submitError ? <AdminNotice tone="error">{submitError}</AdminNotice> : null}
            <Tabs
              value={tab}
              onValueChange={(value) => setTab(value as typeof tab)}
              className="flex min-h-0 flex-1 flex-col gap-3"
            >
              <TabsList aria-label="编辑用户视图" className="w-fit shrink-0">
                <TabsTrigger value="basic">基本信息</TabsTrigger>
                <TabsTrigger value="access">角色权限</TabsTrigger>
                <TabsTrigger value="classes">班级关系</TabsTrigger>
              </TabsList>

              <TabsContent value="basic" className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto pt-1">
                <form
                  id="platform-account-basic-form"
                  className="grid max-w-lg gap-4"
                  onSubmit={(event) => { event.preventDefault(); void save(); }}
                >
                  <label className="grid gap-1.5 text-sm">
                    <span className="font-medium">用户名</span>
                    <Input
                      aria-label="用户名"
                      value={username}
                      maxLength={64}
                      disabled={busy || !canEditUsername}
                      aria-invalid={usernameInvalid}
                      onChange={(event) => {
                        setUsername(event.target.value);
                        profileOpIdRef.current = null;
                        setSubmitError(null);
                      }}
                    />
                    {usernameInvalid ? (
                      <span className="text-xs text-destructive">仅支持 1-64 位小写字母、数字及 . _ @ -</span>
                    ) : null}
                  </label>
                  <label className="grid gap-1.5 text-sm">
                    <span className="font-medium">姓名</span>
                    <Input
                      aria-label="姓名"
                      value={displayName}
                      maxLength={80}
                      required
                      disabled={busy}
                      aria-invalid={displayNameInvalid}
                      onChange={(event) => {
                        setDisplayName(event.target.value);
                        profileOpIdRef.current = null;
                        setSubmitError(null);
                      }}
                    />
                  </label>
                </form>
              </TabsContent>

              <TabsContent value="access" className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-hidden pt-1">
                <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3" role="group" aria-label="账号角色">
                  {visibleRoles.map((role) => {
                    const checked = draftRoles.some((item) => item.roleKey === role.key);
                    const assignable = checked || Boolean(defaultScopeForRole(role, account));
                    const locked = busy || !assignable || (isSelf && role.key === 'platform_admin') || account.accountLifecycle === 'legacy_review';
                    return (
                      <label
                        key={role.id}
                        title={!assignable ? '该账号尚未绑定所属云空间' : undefined}
                        className={`inline-flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium transition-colors select-none ${
                          checked
                            ? 'border-primary/50 bg-primary/8 text-foreground'
                            : 'border-border bg-card text-muted-foreground'
                        } ${locked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:border-foreground/30'}`}
                      >
                        <Checkbox
                          aria-label={`角色 ${role.name}`}
                          checked={checked}
                          disabled={locked}
                          onCheckedChange={() => toggleRole(role)}
                        />
                        <span>{role.name}</span>
                      </label>
                    );
                  })}
                  {hasPlatformAdmin ? (
                    <span className="admin-pill admin-pill-success">已包含全部模块权限</span>
                  ) : null}
                </div>
                <PermissionCategoryTabs
                  catalog={catalog}
                  selected={effectiveSelected}
                  includeNonCustomizable
                  inheritedKeys={inheritedKeys}
                  disabledKeys={isSelf ? CORE_SELF_PERMISSIONS : undefined}
                  disabled={busy || account.accountLifecycle === 'legacy_review'}
                  onChange={(key, checked) => applyPermissionChanges([key], checked)}
                  onToggleCategory={(keys, checked) => applyPermissionChanges(keys, checked)}
                />
              </TabsContent>

              <TabsContent value="classes" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden pt-1">
                {account.classes.length ? (
                  <div className="min-h-0 flex-1 overflow-y-auto border border-border">
                    <table className="w-full border-collapse text-left text-sm" aria-label="关联班级">
                      <thead>
                        <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                          <th className="px-3.5 py-2.5 font-medium">班级名称</th>
                          <th className="px-3.5 py-2.5 font-medium">关系身份</th>
                          <th className="px-3.5 py-2.5 font-medium">状态</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {account.classes.map((item) => {
                          const state = classStatus(item.expiresAt);
                          const relationLabel = item.relation === 'teacher' ? '任课老师' : item.relation === 'learner' ? '所属学员' : '关联班级';
                          return (
                            <tr key={`${item.id}:${item.relation ?? ''}`}>
                              <td className="px-3.5 py-2.5">
                                <div className="font-medium">{item.name}</div>
                                {item.code ? <div className="font-mono text-xs text-muted-foreground">{item.code}</div> : null}
                              </td>
                              <td className="px-3.5 py-2.5 text-muted-foreground">{relationLabel}</td>
                              <td className="px-3.5 py-2.5">
                                <span className={`admin-pill admin-pill-${state.tone}`}>{state.label}</span>
                                {item.expiresAt ? (
                                  <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">
                                    {formatAccountTime(item.expiresAt)}
                                  </span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="flex flex-1 items-center justify-center border border-border text-sm text-muted-foreground">
                    暂无关联班级
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </div>
        )}
      </AdminDialog>
      {draft.confirmation}
    </>
  );
}
