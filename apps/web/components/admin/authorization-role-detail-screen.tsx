'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminRoutePlaceholder, ContentActivity } from '@/components/admin/shared/content-activity';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { createClientUuid } from '@/lib/client-uuid';
import {
  fetchPermissionCatalog,
  fetchPlatformRole,
  fetchRoleImpact,
  permissionCatalogCacheKey,
  roleDescription,
  savePlatformRole,
  scopeLabels,
  type PageResult,
  type PermissionItem,
  type PlatformRole,
  type RoleImpact,
} from '@/lib/platform-accounts-api';
import { managementReturnPath } from '@/lib/platform-management-navigation';
import { FixedPagePagination } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminRouteLink, useAdminRouter } from './shared/admin-route-link';
import { PermissionCategoryTabs } from './shared/permission-category-tabs';
import { useAbortController } from './shared/use-async-helpers';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';
import { useUnsavedChanges } from './use-unsaved-changes';

const EDITOR_DIALOG_CLASS = [
  'h-[min(44rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

export function roleModules(role: PlatformRole) {
  const modules = [];
  if (role.permissions.includes('module.workbench.access')) modules.push('工作台');
  if (role.permissions.includes('module.range.access')) modules.push('靶场管理');
  if (role.permissions.includes('module.teaching.access')) modules.push('教学管理');
  const hasLearning =
    role.permissions.includes('module.assessment.access')
    && role.permissions.includes('learning.task.participate');
  if (hasLearning) modules.push('学习中心');
  if (modules.length) return modules.join('、');
  return role.permissions.includes('account.self.read') ? '个人账号' : '暂无模块入口';
}

const staleMessage = '角色或关联授权已变化，请重新核对当前角色与影响范围。';

type RoleDetailProps = {
  roleId?: string;
  copyFrom?: string;
  initialEdit?: boolean;
  returnTo?: string;
  saved?: boolean;
};

export function AuthorizationRoleDetailScreen(props: RoleDetailProps) {
  const context = usePlatformManagement();
  const key = `${context.source}:${props.roleId ?? 'new'}:${props.copyFrom ?? ''}`;
  return <RoleDetailContent key={key} context={context} {...props} />;
}

function RoleDetailContent({
  context,
  roleId,
  copyFrom,
  initialEdit = false,
  returnTo,
  saved = false,
}: RoleDetailProps & { context: ReturnType<typeof usePlatformManagement> }) {
  const router = useAdminRouter();
  const back = managementReturnPath(returnTo, 'roles');
  const [editing, setEditing] = useState(initialEdit || !roleId);
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState<string | null>(saved ? '角色已保存。' : null);
  const sourceId = roleId ?? copyFrom;
  const cache = useAdminScreenCache();

  const loader = useCallback(
    async (base: string, token: string, signal: AbortSignal) => {
      const [role, catalog] = await Promise.all([
        sourceId ? fetchPlatformRole(base, token, sourceId, signal) : Promise.resolve(null),
        cache
          ? cache.load(base, token, permissionCatalogCacheKey, () =>
            fetchPermissionCatalog(base, token),
          )
          : fetchPermissionCatalog(base, token, signal),
      ]);
      return { role, catalog };
    },
    [cache, sourceId],
  );

  const { data, error, reload } = useAdminData(loader, context.isPlatformAdmin);
  const mode = roleId ? 'edit' : copyFrom ? 'copy' : 'create';
  const writable = context.writable && (!roleId || data?.role?.preset === false);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权管理角色。</AdminNotice>;

  const title = !roleId
    ? copyFrom
      ? '复制角色'
      : '创建角色'
    : editing && writable
      ? '编辑角色'
      : data?.role?.name ?? '角色详情';
  const readOnlyRole = data?.role;

  return (
    <div className="admin-screen">
      <section className="admin-workbench-surface">
        {data && editing && writable && context.session.token ? (
          <RoleEditor
            key={`${mode}:${data.role?.id ?? 'new'}`}
            mode={mode}
            role={data.role}
            catalog={data.catalog}
            token={context.session.token}
            title={title}
            onClose={() => router.push(back)}
            onSaved={(savedId) => {
              if (roleId) {
                setEditing(false);
                setNotice('角色已保存。');
                void reload();
              } else {
                const params = new URLSearchParams({ returnTo: back, saved: '1' });
                router.replace(`/admin/workbench/roles/${encodeURIComponent(savedId)}?${params}`);
              }
            }}
          />
        ) : (
          <>
            <AdminPageHeader
              title={title}
              action={
                <>
                  <Button variant="outline" asChild>
                    <AdminRouteLink href={back}>返回角色列表</AdminRouteLink>
                  </Button>
                  {readOnlyRole && context.writable ? (
                    <>
                      <Button
                        id="role-detail-copy"
                        variant="outline"
                        onClick={() => setCopying(true)}
                      >
                        复制角色
                      </Button>
                      {!readOnlyRole.preset ? (
                        <Button onClick={() => setEditing(true)}>编辑角色</Button>
                      ) : null}
                    </>
                  ) : null}
                </>
              }
            />
            {copying && readOnlyRole && data && context.writable && context.session.token ? (
              <RoleEditor
                mode="copy"
                role={readOnlyRole}
                catalog={data.catalog}
                token={context.session.token}
                title="复制角色"
                returnFocusId="role-detail-copy"
                onClose={() => setCopying(false)}
                onSaved={() => {
                  setCopying(false);
                  setNotice('角色副本已创建。');
                }}
              />
            ) : null}
            <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
            {!context.writable ? (
              <AdminNotice className="mt-4" tone="info">
                当前环境仅供查看，尚未开放账号与角色修改。
              </AdminNotice>
            ) : null}
            {error ? (
              <AdminNotice
                className="mt-4"
                tone="error"
                actions={
                  <Button variant="outline" onClick={() => void reload()}>
                    重试加载
                  </Button>
                }
              >
                {error}
              </AdminNotice>
            ) : !data ? (
              <ContentActivity label="正在加载角色" />
            ) : readOnlyRole ? (
              <div className="grid gap-6 py-5">
                <dl className="grid gap-4 border-b border-border pb-5 text-sm [overflow-wrap:anywhere] sm:grid-cols-3">
                  <div>
                    <dt className="text-muted-foreground">角色类型</dt>
                    <dd className="mt-1">
                      {readOnlyRole.preset ? '预置角色 · 只读' : '自定义角色'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">主要模块</dt>
                    <dd className="mt-1">{roleModules(readOnlyRole)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">关联用户</dt>
                    <dd className="mt-1 font-mono tabular-nums">
                      {readOnlyRole.memberCount ?? '未取得'}
                    </dd>
                  </div>
                  <div className="sm:col-span-3">
                    <dt className="text-muted-foreground">说明</dt>
                    <dd className="mt-1">{roleDescription(readOnlyRole) || '未填写'}</dd>
                  </div>
                </dl>
                <section id="permissions" aria-label="权限明细">
                  <PermissionCategoryTabs
                    catalog={data.catalog}
                    selected={readOnlyRole.permissions}
                    readOnly
                    panelClassName="max-h-[26rem]"
                  />
                </section>
                <p className="text-sm text-muted-foreground">
                  适用范围：
                  {readOnlyRole.availableScopes.map((scope) => scopeLabels[scope]).join('、')
                    || '暂无可授予范围'}
                  。
                </p>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

export function RoleEditor({
  mode,
  role,
  catalog,
  token,
  title,
  inDialog: inDialogProp,
  onClose,
  returnFocusId,
  onSaved,
}: {
  mode: 'create' | 'copy' | 'edit';
  role: PlatformRole | null;
  catalog: PermissionItem[];
  token: string;
  title: string;
  inDialog?: boolean;
  onClose: () => void;
  returnFocusId?: string;
  onSaved: (id: string) => void;
}) {
  const inDialog = inDialogProp ?? (mode === 'edit' || Boolean(returnFocusId));
  const allowed = new Set(catalog.filter((item) => item.customizable).map((item) => item.key));
  const sourceName = role?.name ?? '';
  const initialPermissions = [
    ...new Set(role?.permissions.filter((key) => allowed.has(key)) ?? []),
  ];
  const initial = useRef({
    name:
      mode === 'copy'
        ? `${sourceName.slice(0, 38).replace(/[\uD800-\uDBFF]$/, '')}副本`
        : sourceName,
    description: role ? roleDescription(role) ?? '' : '',
    permissions: initialPermissions,
  });

  const [name, setName] = useState(initial.current.name);
  const [description, setDescription] = useState(initial.current.description);
  const [permissions, setPermissions] = useState(initial.current.permissions);
  const [baseline, setBaseline] = useState(role);
  const [impact, setImpact] = useState<(PageResult<RoleImpact> & { revision: number }) | null>(
    null,
  );
  const impactHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!impact || !impactHeading.current) return;
    const heading = impactHeading.current;
    heading.focus({ preventScroll: true });
    const scroller = heading.closest<HTMLElement>('#platform-role-form, .admin-dialog-body');
    if (scroller) {
      const inset = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      scroller.scrollTop +=
        heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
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

  const dirty =
    name !== initial.current.name
    || description !== initial.current.description
    || [...permissions].sort().join('|') !== [...initial.current.permissions].sort().join('|');

  useEffect(() => () => abort(), [abort]);

  const draft = useUnsavedChanges({
    when: () => (dirty || busy) && !saved.current,
    onClose,
    title: '放弃未保存的角色修改？',
    pending: busy,
  });

  const invalidate = () => {
    setImpact(null);
    setConfirmed(false);
    setError(stale ? staleMessage : null);
  };

  async function loadImpact(page = 1, recheck = false) {
    if (!baseline || busy || (stale && !recheck)) return;
    const request = nextSignal();
    setBusy(true);
    setError(null);
    setImpact(null);
    setConfirmed(false);
    try {
      const current = recheck
        ? await fetchPlatformRole(resolveAdminApiBaseUrl(), token, baseline.id, request.signal)
        : baseline;
      const result = await fetchRoleImpact(
        resolveAdminApiBaseUrl(),
        token,
        current.id,
        page,
        request.signal,
      );
      if (request.signal.aborted) return;
      if (current.preset || result.revision !== current.revision) {
        setStale(true);
        setError(staleMessage);
      } else {
        setBaseline(current);
        setImpact(result);
        setStale(false);
        setRechecked(recheck || rechecked);
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '影响范围加载失败，请重试。');
      }
    } finally {
      clear(request);
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function submit() {
    if (busy || stale || !name.trim() || !permissions.length) return;
    if (mode === 'edit' && !impact) {
      await loadImpact();
      return;
    }
    if (mode === 'edit' && (!confirmed || impact?.revision !== baseline?.revision)) return;
    const request = nextSignal();
    setBusy(true);
    setError(null);
    try {
      if (mode !== 'edit') operationId.current ??= createClientUuid();
      const payload = {
        name: name.trim(),
        description: description.trim(),
        permissions,
        ...(mode === 'edit'
          ? { expectedVersion: baseline!.revision }
          : { operationId: operationId.current! }),
      };
      const result = await savePlatformRole(
        resolveAdminApiBaseUrl(),
        token,
        mode === 'edit' ? baseline!.id : null,
        payload,
        request.signal,
      );
      if (!request.signal.aborted) {
        saved.current = true;
        onSaved(result.id);
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '角色保存失败，请重试。');
        setImpact(null);
        setConfirmed(false);
        if (mode === 'edit') setStale(true);
      }
    } finally {
      clear(request);
      if (!request.signal.aborted) setBusy(false);
    }
  }

  const submitLabel = busy
    ? '正在处理…'
    : mode === 'edit' && !impact
      ? '查看影响并继续'
      : inDialog && mode === 'create'
        ? '创建角色'
        : '保存角色';

  const submitDisabled =
    busy || stale || !name.trim() || !permissions.length || (impact !== null && !confirmed);

  const controls = (
    <>
      {!inDialog && dirty ? (
        <span className="mr-auto text-left text-xs text-muted-foreground">有未保存的修改。</span>
      ) : null}
      <Button form="platform-role-form" type="submit" disabled={submitDisabled}>
        {submitLabel}
      </Button>
    </>
  );

  const hasSupplemental = Boolean((rechecked && baseline) || impact);
  const formClass = inDialog
    ? `flex min-h-0 flex-1 flex-col gap-4 ${hasSupplemental ? 'overflow-y-auto' : 'overflow-hidden'}`
    : 'grid gap-5';

  const form = (
    <div className={inDialog ? 'flex min-h-0 flex-1 flex-col gap-4 overflow-hidden' : 'grid gap-6 py-5'}>
      <form
        id="platform-role-form"
        className={formClass}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error ? (
          <AdminNotice
            className="shrink-0"
            tone="error"
            actions={
              stale ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void loadImpact(1, true)}
                >
                  重新核对当前角色
                </Button>
              ) : undefined
            }
          >
            {error}
          </AdminNotice>
        ) : null}
        <div className="grid shrink-0 gap-4 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">角色名称</span>
            <Input
              aria-label="角色名称"
              required
              maxLength={40}
              disabled={busy}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                invalidate();
              }}
            />
          </label>
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">角色描述</span>
            <Input
              aria-label="角色描述"
              maxLength={120}
              disabled={busy}
              value={description}
              onChange={(event) => {
                setDescription(event.target.value);
                invalidate();
              }}
            />
          </label>
        </div>
        {mode === 'copy' && role && role.permissions.some((key) => !allowed.has(key)) ? (
          <AdminNotice className="shrink-0" tone="info">副本仅保留可自定义的功能。</AdminNotice>
        ) : null}
        <PermissionCategoryTabs
          catalog={catalog}
          selected={permissions}
          disabled={busy}
          className={inDialog && hasSupplemental ? 'flex-none!' : undefined}
          panelClassName={
            inDialog ? (hasSupplemental ? 'h-[15rem] flex-none!' : '') : 'h-[22rem] flex-none!'
          }
          onChange={(key, checked) => {
            setPermissions((current) =>
              checked
                ? current.includes(key)
                  ? current
                  : [...current, key]
                : current.filter((item) => item !== key),
            );
            invalidate();
          }}
          onToggleCategory={(keys, checked) => {
            setPermissions((current) => {
              const next = new Set(current);
              for (const key of keys) {
                if (checked) next.add(key);
                else next.delete(key);
              }
              return [...next];
            });
            invalidate();
          }}
        />
        {rechecked && baseline ? (
          <section
            className="grid shrink-0 gap-2 border-t border-border pt-4 text-sm"
            aria-label="当前角色核对"
          >
            <h2 className="font-semibold">当前服务器角色</h2>
            <p>
              {baseline.name} · 关联用户{' '}
              <span className="font-mono">{baseline.memberCount ?? '未取得'}</span>
            </p>
            <p>
              {catalog
                .filter((item) => baseline.permissions.includes(item.key))
                .map((item) => item.label)
                .join('、')}
            </p>
            <p className="text-muted-foreground">草稿已保留，请对照当前角色重新核对本次修改。</p>
          </section>
        ) : null}
        {impact ? (
          <section
            className="grid shrink-0 gap-3 border-t border-border pt-4 [overflow-wrap:anywhere]"
            aria-label="角色变更影响"
          >
            <h2 ref={impactHeading} tabIndex={-1} className="text-base font-semibold">
              本次变更影响 {impact.total} 项用户授权
            </h2>
            <p className="text-sm text-muted-foreground">保存后立即生效。</p>
            {impact.items.length ? (
              <ul className="divide-y divide-border text-sm">
                {impact.items.map((item) => (
                  <li className="flex justify-between gap-4 py-2" key={item.id}>
                    <span>
                      {item.user.displayName || item.user.loginUsername}
                      <span className="ml-2 font-mono text-xs text-muted-foreground">
                        {item.user.loginUsername}
                      </span>
                    </span>
                    <span>
                      {scopeLabels[item.scopeType]}
                      {item.scopeType === 'class' && item.scopeId ? ` · ${item.scopeId}` : ''} ·{' '}
                      {item.user.status === 'active' ? '已启用' : '已停用'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">当前没有用户使用此角色。</p>
            )}
            {impact.total > impact.pageSize ? (
              <FixedPagePagination
                label="角色变更影响分页"
                page={impact.page}
                pageSize={impact.pageSize}
                total={impact.total}
                isPending={busy}
                onPageSelect={(value) => void loadImpact(value)}
              />
            ) : null}
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                aria-label="确认角色变更影响"
                disabled={busy || stale}
                checked={confirmed}
                onCheckedChange={(value) => setConfirmed(value === true)}
              />
              <span>确认调整此角色的功能。</span>
            </label>
          </section>
        ) : null}
      </form>
      {!inDialog ? (
        <div className="sticky bottom-0 flex items-center justify-end gap-3 border-t border-border bg-card py-3">
          {controls}
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      {inDialog ? (
        <AdminDialog
          open
          title={title}
          size="wide"
          pending={busy}
          returnFocusId={returnFocusId}
          className={EDITOR_DIALOG_CLASS}
          onOpenChange={(open) => {
            if (!open) draft.close();
          }}
          footer={
            <>
              <Button variant="outline" disabled={busy} onClick={draft.close}>
                {returnFocusId || inDialogProp ? '取消' : '返回角色列表'}
              </Button>
              {controls}
            </>
          }
        >
          {form}
        </AdminDialog>
      ) : (
        <>
          <AdminPageHeader
            title={title}
            action={
              <Button variant="outline" disabled={busy} onClick={draft.close}>
                返回角色列表
              </Button>
            }
          />
          {form}
        </>
      )}
      {draft.confirmation}
    </>
  );
}
