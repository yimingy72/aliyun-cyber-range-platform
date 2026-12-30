'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { AdminApiError } from '@/lib/api-client';
import { createClientUuid } from '@/lib/client-uuid';
import {
  fetchPlatformRole, fetchRoleImpact, roleDescription, savePlatformRole, scopeLabels,
  type PageResult, type PermissionItem, type PlatformRole, type RoleImpact,
} from '@/lib/platform-accounts-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { FixedPagePagination } from './admin-pagination';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';
import { PermissionCategoryTabs } from './shared/permission-category-tabs';
import { useAbortController, useLatestRef } from './shared/use-async-helpers';
import { useUnsavedChanges } from './use-unsaved-changes';

const DIALOG_FRAME_CLASS = [
  'h-[min(44rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

const staleMessage = '角色或关联授权已变化，请重新核对当前角色与影响范围。';

export type RoleDetailFocusSection = 'overview' | 'permissions';

export type AuthorizationRoleDetailDialogProps = {
  roleId: string;
  initialRole?: PlatformRole | null;
  catalog: readonly PermissionItem[] | null;
  catalogError?: string | null;
  onRetryCatalog?: () => void;
  token: string;
  writable: boolean;
  initialFocusSection?: RoleDetailFocusSection;
  returnFocusId?: string;
  onClose: () => void;
  onCopy?: (role: PlatformRole) => void;
  onEdit?: (role: PlatformRole) => void;
  onDelete?: (role: PlatformRole) => void;
  onMissing?: () => void;
};

export function AuthorizationRoleDetailDialog({
  roleId, initialRole = null, catalog, catalogError, onRetryCatalog, token, writable,
  initialFocusSection = 'overview', returnFocusId, onClose, onCopy, onEdit, onDelete, onMissing,
}: AuthorizationRoleDetailDialogProps) {
  const [fetchedRole, setFetchedRole] = useState<PlatformRole | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { nextSignal, abort, clear } = useAbortController();
  const onMissingRef = useLatestRef(onMissing);
  const permissionsSectionRef = useRef<HTMLElement | null>(null);
  const permissionsFocusRef = useRef<HTMLElement | null>(null);
  const didFocusPermissionsRef = useRef(false);

  const loadRole = useCallback(async () => {
    const controller = nextSignal();
    setLoading(true);
    setError(null);
    try {
      const loaded = await fetchPlatformRole(resolveAdminApiBaseUrl(), token, roleId, controller.signal);
      if (!controller.signal.aborted) setFetchedRole(loaded);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && failure.status === 404 && onMissingRef.current) {
          onMissingRef.current();
          return;
        }
        setError(getErrorMessage(failure, '角色详情加载失败，请重试。'));
      }
    } finally {
      clear(controller);
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [clear, nextSignal, onMissingRef, roleId, token]);

  useEffect(() => {
    setFetchedRole(null);
    didFocusPermissionsRef.current = false;
    void loadRole();
    return () => abort();
  }, [abort, loadRole]);

  const displayRole = fetchedRole ?? initialRole;

  const syncPermissionsFocusTarget = useCallback(() => {
    const container = permissionsSectionRef.current;
    permissionsFocusRef.current = !container ? null : (
      container.querySelector<HTMLButtonElement>('[aria-label="权限分类"] button[aria-pressed="true"]')
      ?? container.querySelector<HTMLButtonElement>('[aria-label="权限分类"] button')
      ?? container
    );
  }, []);

  useLayoutEffect(() => {
    if (initialFocusSection !== 'permissions') { permissionsFocusRef.current = null; return; }
    syncPermissionsFocusTarget();
  }, [catalog, displayRole, initialFocusSection, syncPermissionsFocusTarget]);

  useEffect(() => {
    if (initialFocusSection !== 'permissions' || didFocusPermissionsRef.current || !displayRole || !catalog) return;
    syncPermissionsFocusTarget();
    const target = permissionsFocusRef.current;
    if (!target) return;
    didFocusPermissionsRef.current = true;
    target.focus({ preventScroll: true });
  }, [catalog, displayRole, initialFocusSection, syncPermissionsFocusTarget]);

  const titleBadge = displayRole ? (
    <span className={`admin-pill admin-pill-${displayRole.preset ? 'neutral' : 'success'}`}>
      {displayRole.preset ? '预置角色' : '自定义角色'}
    </span>
  ) : null;
  const scopesText = displayRole ? displayRole.availableScopes.map((s) => scopeLabels[s]).join('、') || '暂无可授予范围' : '—';
  const retryButton = <Button size="sm" variant="outline" onClick={() => void loadRole()}>重试加载</Button>;

  return (
    <AdminDialog
      open size="wide" title={displayRole?.name ?? '角色详情'} titleBadge={titleBadge}
      className={DIALOG_FRAME_CLASS}
      initialFocusRef={initialFocusSection === 'permissions' ? permissionsFocusRef : undefined}
      returnFocusId={returnFocusId} onOpenChange={(open) => { if (!open) onClose(); }}
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          {displayRole && writable ? (
            <div className="flex flex-wrap items-center gap-2">
              {onCopy ? <Button size="sm" variant="outline" disabled={!catalog} onClick={() => onCopy(displayRole)}>复制角色</Button> : null}
              {!displayRole.preset && onEdit ? <Button size="sm" variant="outline" disabled={!catalog} onClick={() => onEdit(displayRole)}>编辑角色</Button> : null}
              {!displayRole.preset && onDelete ? <Button size="sm" variant="destructive" onClick={() => onDelete(displayRole)}>删除角色</Button> : null}
            </div>
          ) : null}
          <Button size="sm" variant="outline" className="ml-auto" onClick={onClose}>关闭</Button>
        </div>
      }
    >
      {error && !displayRole ? (
        <div className="flex flex-1 items-start"><AdminNotice tone="error" actions={retryButton}>{error}</AdminNotice></div>
      ) : !displayRole && loading ? (
        <div className="flex flex-1 items-center justify-center"><ContentActivity label="正在加载角色详情" /></div>
      ) : displayRole ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {error ? <AdminNotice tone="error" actions={retryButton}>{error}</AdminNotice> : null}
          <dl className="admin-dialog-summary shrink-0 sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]!">
            <dt>权限总数</dt>
            <dd className="font-mono tabular-nums">{displayRole.permissions.length} 项</dd>
            <dt>关联用户</dt>
            <dd className="font-mono tabular-nums">{displayRole.memberCount ?? '未取得'}</dd>
            <dt>适用范围</dt>
            <dd>{scopesText}</dd>
            <dt>角色描述</dt>
            <dd>{roleDescription(displayRole) || '—'}</dd>
          </dl>
          <section ref={permissionsSectionRef} tabIndex={-1} aria-label="权限明细" className="flex min-h-0 flex-1 flex-col outline-none">
            {catalogError ? (
              <AdminNotice tone="error" actions={onRetryCatalog ? <Button size="sm" variant="outline" onClick={onRetryCatalog}>重试权限目录</Button> : undefined}>
                {catalogError}
              </AdminNotice>
            ) : !catalog ? (
              <div className="flex flex-1 items-center justify-center"><ContentActivity label="正在加载权限明细" /></div>
            ) : (
              <PermissionCategoryTabs catalog={catalog} selected={displayRole.permissions} readOnly />
            )}
          </section>
        </div>
      ) : null}
    </AdminDialog>
  );
}

export function RoleEditor({ mode, role, catalog, token, title, onClose, returnFocusId, onSaved }: {
  mode: 'create' | 'copy' | 'edit';
  role: PlatformRole | null;
  catalog: PermissionItem[];
  token: string;
  title: string;
  onClose: () => void;
  returnFocusId?: string;
  onSaved: (id: string) => void;
}) {
  const allowed = new Set(catalog.filter((item) => item.customizable).map((item) => item.key));
  const sourceName = role?.name ?? '';
  const initial = useRef({
    name: mode === 'copy' ? `${sourceName.slice(0, 38).replace(/[\uD800-\uDBFF]$/, '')}副本` : sourceName,
    description: role ? roleDescription(role) ?? '' : '',
    permissions: [...new Set(role?.permissions.filter((key) => allowed.has(key)) ?? [])],
  });

  const [name, setName] = useState(initial.current.name);
  const [description, setDescription] = useState(initial.current.description);
  const [permissions, setPermissions] = useState(initial.current.permissions);
  const [baseline, setBaseline] = useState(role);
  const [impact, setImpact] = useState<(PageResult<RoleImpact> & { revision: number }) | null>(null);
  const impactHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!impact || !impactHeading.current) return;
    const heading = impactHeading.current;
    heading.focus({ preventScroll: true });
    const scroller = heading.closest<HTMLElement>('#platform-role-form, .admin-dialog-body');
    if (scroller) {
      const inset = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
    }
  }, [impact]);

  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [rechecked, setRechecked] = useState(false);
  const saved = useRef(false);
  const operationId = useRef<string | null>(null);
  const { nextSignal, abort, clear } = useAbortController();

  const dirty = name !== initial.current.name
    || description !== initial.current.description
    || [...permissions].sort().join('|') !== [...initial.current.permissions].sort().join('|');

  useEffect(() => () => abort(), [abort]);

  const draft = useUnsavedChanges({
    when: () => (dirty || busy) && !saved.current,
    onClose,
    title: '放弃未保存的角色修改？',
    pending: busy,
  });

  const invalidate = () => { setImpact(null); setConfirmed(false); setError(stale ? staleMessage : null); };

  async function loadImpact(page = 1, recheck = false) {
    if (!baseline || busy || (stale && !recheck)) return;
    const request = nextSignal();
    setBusy(true); setError(null); setImpact(null); setConfirmed(false);
    try {
      const current = recheck ? await fetchPlatformRole(resolveAdminApiBaseUrl(), token, baseline.id, request.signal) : baseline;
      const result = await fetchRoleImpact(resolveAdminApiBaseUrl(), token, current.id, page, request.signal);
      if (request.signal.aborted) return;
      if (current.preset || result.revision !== current.revision) {
        setStale(true); setError(staleMessage);
      } else {
        setBaseline(current); setImpact(result); setStale(false); setRechecked(recheck || rechecked);
      }
    } catch (failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '影响范围加载失败，请重试。');
    } finally {
      clear(request);
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function submit() {
    if (busy || stale || !name.trim() || !permissions.length) return;
    if (mode === 'edit' && !impact) { await loadImpact(); return; }
    if (mode === 'edit' && (!confirmed || impact?.revision !== baseline?.revision)) return;
    const request = nextSignal();
    setBusy(true); setError(null);
    try {
      if (mode !== 'edit') operationId.current ??= createClientUuid();
      const payload = {
        name: name.trim(),
        description: description.trim(),
        permissions,
        ...(mode === 'edit' ? { expectedVersion: baseline!.revision } : { operationId: operationId.current! }),
      };
      const result = await savePlatformRole(resolveAdminApiBaseUrl(), token, mode === 'edit' ? baseline!.id : null, payload, request.signal);
      if (!request.signal.aborted) { saved.current = true; onSaved(result.id); }
    } catch (failure) {
      if (!request.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '角色保存失败，请重试。');
        setImpact(null); setConfirmed(false);
        if (mode === 'edit') setStale(true);
      }
    } finally {
      clear(request);
      if (!request.signal.aborted) setBusy(false);
    }
  }

  const submitLabel = busy ? '正在处理…' : mode === 'edit' && !impact ? '查看影响并继续' : mode === 'create' ? '创建角色' : '保存角色';
  const submitDisabled = busy || stale || !name.trim() || !permissions.length || (impact !== null && !confirmed);
  const hasSupplemental = Boolean((rechecked && baseline) || impact);

  return (
    <>
      <AdminDialog
        open title={title} size="wide" pending={busy} returnFocusId={returnFocusId} className={DIALOG_FRAME_CLASS}
        onOpenChange={(open) => { if (!open) draft.close(); }}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={draft.close}>取消</Button>
            <Button form="platform-role-form" type="submit" disabled={submitDisabled}>{submitLabel}</Button>
          </>
        }
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
          <form
            id="platform-role-form"
            className={`flex min-h-0 flex-1 flex-col gap-4 ${hasSupplemental ? 'overflow-y-auto' : 'overflow-hidden'}`}
            onSubmit={(event) => { event.preventDefault(); void submit(); }}
          >
            {error ? (
              <AdminNotice
                className="shrink-0" tone="error"
                actions={stale ? <Button type="button" variant="outline" disabled={busy} onClick={() => void loadImpact(1, true)}>重新核对当前角色</Button> : undefined}
              >
                {error}
              </AdminNotice>
            ) : null}
            <div className="grid shrink-0 gap-4 sm:grid-cols-2">
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">角色名称</span>
                <Input aria-label="角色名称" required maxLength={40} disabled={busy} value={name}
                  onChange={(event) => { setName(event.target.value); invalidate(); }} />
              </label>
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">角色描述</span>
                <Input aria-label="角色描述" maxLength={120} disabled={busy} value={description}
                  onChange={(event) => { setDescription(event.target.value); invalidate(); }} />
              </label>
            </div>
            {mode === 'copy' && role && role.permissions.some((key) => !allowed.has(key)) ? (
              <AdminNotice className="shrink-0" tone="info">副本仅保留可自定义的功能。</AdminNotice>
            ) : null}
            <PermissionCategoryTabs
              catalog={catalog} selected={permissions} disabled={busy}
              className={hasSupplemental ? 'flex-none!' : undefined}
              panelClassName={hasSupplemental ? 'h-[15rem] flex-none!' : ''}
              onChange={(key, checked) => {
                setPermissions((cur) => checked ? (cur.includes(key) ? cur : [...cur, key]) : cur.filter((item) => item !== key));
                invalidate();
              }}
              onToggleCategory={(keys, checked) => {
                setPermissions((cur) => {
                  const next = new Set(cur);
                  for (const key of keys) { if (checked) next.add(key); else next.delete(key); }
                  return [...next];
                });
                invalidate();
              }}
            />
            {rechecked && baseline ? (
              <section className="grid shrink-0 gap-2 border-t border-border pt-4 text-sm" aria-label="当前角色核对">
                <h2 className="font-semibold">当前服务器角色</h2>
                <p>{baseline.name} · 关联用户 <span className="font-mono">{baseline.memberCount ?? '未取得'}</span></p>
                <p>{catalog.filter((item) => baseline.permissions.includes(item.key)).map((item) => item.label).join('、')}</p>
                <p className="text-muted-foreground">草稿已保留，请对照当前角色重新核对本次修改。</p>
              </section>
            ) : null}
            {impact ? (
              <section className="grid shrink-0 gap-3 border-t border-border pt-4 [overflow-wrap:anywhere]" aria-label="角色变更影响">
                <h2 ref={impactHeading} tabIndex={-1} className="text-base font-semibold">本次变更影响 {impact.total} 项用户授权</h2>
                <p className="text-sm text-muted-foreground">保存后立即生效。</p>
                {impact.items.length ? (
                  <ul className="divide-y divide-border text-sm">
                    {impact.items.map((item) => (
                      <li className="flex justify-between gap-4 py-2" key={item.id}>
                        <span>
                          {item.user.displayName || item.user.loginUsername}
                          <span className="ml-2 font-mono text-xs text-muted-foreground">{item.user.loginUsername}</span>
                        </span>
                        <span>
                          {scopeLabels[item.scopeType]}{item.scopeType === 'class' && item.scopeId ? ` · ${item.scopeId}` : ''} · {item.user.status === 'active' ? '已启用' : '已停用'}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-sm text-muted-foreground">当前没有用户使用此角色。</p>}
                {impact.total > impact.pageSize ? (
                  <FixedPagePagination label="角色变更影响分页" page={impact.page} pageSize={impact.pageSize} total={impact.total}
                    isPending={busy} onPageSelect={(value) => void loadImpact(value)} />
                ) : null}
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox aria-label="确认角色变更影响" disabled={busy || stale} checked={confirmed}
                    onCheckedChange={(value) => setConfirmed(value === true)} />
                  <span>确认调整此角色的功能。</span>
                </label>
              </section>
            ) : null}
          </form>
        </div>
      </AdminDialog>
      {draft.confirmation}
    </>
  );
}
