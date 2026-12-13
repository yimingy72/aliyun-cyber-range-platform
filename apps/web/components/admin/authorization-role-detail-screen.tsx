'use client';

import { AdminRoutePlaceholder, ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink, useAdminRouter } from './shared/admin-route-link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { managementReturnPath } from '@/lib/platform-management-navigation';
import { fetchPermissionCatalog, permissionCatalogCacheKey, fetchPlatformRole, fetchRoleImpact, savePlatformRole, roleDescription, scopeLabels,
  type PageResult, type PermissionItem, type PlatformRole, type RoleImpact } from '@/lib/platform-accounts-api';
import { AdminDialog } from './shared/admin-dialog';
import { FixedPagePagination } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { useAdminData } from './use-admin-data';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { useUnsavedChanges } from './use-unsaved-changes';
import { usePlatformManagement } from './use-platform-management';

export function roleModules(role: PlatformRole) {
  const modules = [];
  if (role.permissions.includes('module.workbench.access')) modules.push('工作台');
  if (role.permissions.includes('module.range.access')) modules.push('靶场管理');
  if (role.permissions.includes('module.teaching.access')) modules.push('教学管理');
  if (role.permissions.includes('module.assessment.access') && role.permissions.includes('learning.task.participate')) modules.push('学习中心');
  return modules.join('、') || (role.permissions.includes('account.self.read') ? '个人账号' : '暂无模块入口');
}

const permissionGroup = (key: string) => key.startsWith('range.') || key === 'module.range.access' ? '靶场管理'
  : key.startsWith('teaching.') || key === 'module.teaching.access' || key === 'iam.user.create_learner' ? '教学管理'
    : key.startsWith('learning.') || key === 'module.assessment.access' ? '学习中心'
    : key.startsWith('iam.') || key.startsWith('platform.') ? '账号与平台管理' : '工作台与个人账号';
const rangePermissionSections = [
  { title: '模块入口', prefixes: ['module.range.'], description: '页面所需功能可由账号的多个有效角色共同提供，实际访问仍按授权范围核验。' },
  { title: '镜像', prefixes: ['range.image.'], description: '镜像中心需“进入靶场”和“查看已发布镜像”。“我的镜像”及镜像导出任务另需“查看本人私有镜像”。' },
  { title: '拓扑', prefixes: ['range.template.'], description: '编排中心需“进入靶场”和“查看已发布拓扑”。拓扑详情还需“查看已发布镜像”。' },
  { title: '单实例', prefixes: ['range.instance.'], description: '实例管理需“进入靶场”和“查看本人单实例”。作业进度另需“查看本人资源任务”。' },
  { title: '编排实例', prefixes: ['range.orchestration.'], description: '编排实例页需“进入靶场”和“查看本人编排实例”。作业进度另需“查看本人资源任务”。应用拓扑变更需同时具有修改拓扑与操作节点功能。' },
  { title: '运行作业与连接信息', prefixes: ['range.job.', 'range.credentials.'], description: '“查看本人资源任务”用于读取运行作业进度。SSH、VNC等连接信息还需对应的实例查看功能，敏感读取仍受资源归属与用途限制。' },
];
const staleMessage = '角色或关联授权已变化，请重新核对当前角色与影响范围。';
type RoleDetailProps = { roleId?: string; copyFrom?: string; initialEdit?: boolean; returnTo?: string; saved?: boolean };

export function AuthorizationRoleDetailScreen(props: RoleDetailProps) {
  const context = usePlatformManagement();
  return <RoleDetailContent key={`${context.source}:${props.roleId ?? 'new'}:${props.copyFrom ?? ''}`} context={context} {...props} />;
}
function RoleDetailContent({ context, roleId, copyFrom, initialEdit = false, returnTo, saved = false }: RoleDetailProps & { context: ReturnType<typeof usePlatformManagement> }) {
  const router = useAdminRouter();
  const back = managementReturnPath(returnTo, 'roles');
  const [editing, setEditing] = useState(initialEdit || !roleId);
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState<string | null>(saved ? '角色已保存。' : null);
  const sourceId = roleId ?? copyFrom;
  const cache = useAdminScreenCache();
  const loader = useCallback(async (base: string, token: string, signal: AbortSignal) => {
    const [role, catalog] = await Promise.all([
      sourceId ? fetchPlatformRole(base, token, sourceId, signal) : Promise.resolve(null),
      cache ? cache.load(base, token, permissionCatalogCacheKey, () => fetchPermissionCatalog(base, token)) : fetchPermissionCatalog(base, token, signal),
    ]);
    return { role, catalog };
  }, [cache, sourceId]);
  const { data, error, reload } = useAdminData(loader, context.isPlatformAdmin);
  const mode = roleId ? 'edit' : copyFrom ? 'copy' : 'create';
  const writable = context.writable && (!roleId || data?.role?.preset === false);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权管理角色。</AdminNotice>;
  const title = !roleId ? copyFrom ? '复制角色' : '创建角色' : editing && writable ? '编辑角色' : data?.role?.name ?? '角色详情';
  const readOnlyRole = data?.role;
  return <div className="admin-screen"><section className="admin-workbench-surface">
    {data && editing && writable && context.session.token ? <RoleEditor key={`${mode}:${data.role?.id ?? 'new'}`} mode={mode} role={data.role} catalog={data.catalog} token={context.session.token} title={title} onClose={() => router.push(back)}
      onSaved={savedId => { if (roleId) { setEditing(false); setNotice('角色已保存。'); void reload(); } else router.replace(`/admin/workbench/roles/${encodeURIComponent(savedId)}?${new URLSearchParams({ returnTo: back, saved: '1' })}`); }} />
      : <>
        <AdminPageHeader title={title} action={<><Button variant="outline" asChild><AdminRouteLink href={back}>返回角色列表</AdminRouteLink></Button>{readOnlyRole && context.writable ? <><Button id="role-detail-copy" variant="outline" onClick={() => setCopying(true)}>复制角色</Button>{!readOnlyRole.preset ? <Button onClick={() => setEditing(true)}>编辑角色</Button> : null}</> : null}</>} />
        {copying && readOnlyRole && data && context.writable && context.session.token &&
          <RoleEditor mode="copy" role={readOnlyRole} catalog={data.catalog} token={context.session.token} title="复制角色" returnFocusId="role-detail-copy"
            onClose={() => setCopying(false)} onSaved={() => { setCopying(false); setNotice('角色副本已创建。'); }} />}
        <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
        {!context.writable ? <AdminNotice className="mt-4" tone="info">当前环境仅供查看，尚未开放账号与角色修改。</AdminNotice> : null}
        {error ? <AdminNotice className="mt-4" tone="error" actions={<Button variant="outline" onClick={() => void reload()}>重试加载</Button>}>{error}</AdminNotice>
          : !data ? <ContentActivity label="正在加载角色" />
            : readOnlyRole ? <div className="grid gap-6 py-5">
              <dl className="grid gap-4 border-b border-border pb-5 text-sm [overflow-wrap:anywhere] sm:grid-cols-3"><div><dt className="text-muted-foreground">角色类型</dt><dd className="mt-1">{readOnlyRole.preset ? '预置角色 · 只读' : '自定义角色'}</dd></div><div><dt className="text-muted-foreground">主要模块</dt><dd className="mt-1">{roleModules(readOnlyRole)}</dd></div><div><dt className="text-muted-foreground">关联用户</dt><dd className="mt-1 font-mono tabular-nums">{readOnlyRole.memberCount ?? '未取得'}</dd></div><div className="sm:col-span-3"><dt className="text-muted-foreground">说明</dt><dd className="mt-1">{roleDescription(readOnlyRole) || '未填写'}</dd></div></dl>
              <section id="permissions" aria-label="权限明细"><PermissionGroups catalog={data.catalog} selected={readOnlyRole.permissions} readOnly /></section>
              <p className="text-sm text-muted-foreground">适用范围为{readOnlyRole.availableScopes.map(scope => scopeLabels[scope]).join('、') || '暂无可授予范围'}。实际对象仍按账号的有效授权、固定归属与班级关系核验。</p>
            </div> : null}
      </>}
  </section></div>;
}

function PermissionGroups({ catalog, selected, readOnly = false, disabled = false, onChange }: { catalog: PermissionItem[]; selected: string[]; readOnly?: boolean; disabled?: boolean; onChange?: (key: string, checked: boolean) => void }) {
  const visible = readOnly ? catalog.filter(item => selected.includes(item.key)) : catalog.filter(item => item.customizable);
  const groups = [...new Set(visible.map(item => permissionGroup(item.key)))];
  return <div className="grid gap-6" aria-label="角色功能">{groups.map(group => {
    const items = visible.filter(item => permissionGroup(item.key) === group);
    const sections = group === '靶场管理' ? rangePermissionSections.map(section => ({ ...section,
      items: items.filter(item => section.prefixes.some(prefix => item.key.startsWith(prefix))),
    })).filter(section => section.items.length > 0) : [{ title: '', description: group === '教学管理'
      ? '班级与学员页面需“进入教学管理”和“查看已绑定班级”。可由账号的其他有效角色提供，实际对象按所管班级核验。' : '', items }];
    return <fieldset className="grid gap-4 border-b border-border pb-5 last:border-0" key={group}>
      <legend className="mb-3 text-base font-semibold">{group}</legend>
      {sections.map(section => <div className="grid min-w-0 gap-3" key={section.title} role="group" aria-label={section.title || group}>
        {section.title ? <div className="grid gap-1"><h2 className="text-sm font-semibold">{section.title}</h2><p className="text-xs leading-relaxed text-muted-foreground">{section.description}</p></div>
          : section.description ? <p className="text-xs leading-relaxed text-muted-foreground">{section.description}</p> : null}
        <div className="grid gap-x-8 gap-y-3 sm:grid-cols-2">{section.items.map(item => <label className="flex min-w-0 items-start gap-2 text-sm" key={item.key}>
          <Checkbox aria-label={item.label} checked={selected.includes(item.key)} disabled={readOnly || disabled} onCheckedChange={checked => onChange?.(item.key, checked === true)} />
          <span className="min-w-0 break-words">{item.label}</span>
        </label>)}</div>
      </div>)}
    </fieldset>;
  })}</div>;
}

export function RoleEditor({ mode, role, catalog, token, title, onClose, returnFocusId, onSaved }: {
  mode: 'create' | 'copy' | 'edit'; role: PlatformRole | null; catalog: PermissionItem[]; token: string; title: string; onClose: () => void; returnFocusId?: string; onSaved: (id: string) => void;
}) {
  const inDialog = mode === 'edit' || Boolean(returnFocusId);
  const allowed = new Set(catalog.filter(item => item.customizable).map(item => item.key));
  const sourceName = role?.name ?? '';
  const initial = useRef({
    name: mode === 'copy' ? `${sourceName.slice(0, 38).replace(/[\uD800-\uDBFF]$/, '')}副本` : sourceName,
    description: role ? roleDescription(role) ?? '' : '',
    permissions: role?.permissions.filter(key => allowed.has(key)) ?? [],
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
    const body = heading.closest('.admin-dialog-body');
    if (body) {
      const inset = parseFloat(getComputedStyle(body).paddingTop) || 0;
      body.scrollTop += heading.getBoundingClientRect().top - body.getBoundingClientRect().top - inset;
    }
  }, [impact]);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [rechecked, setRechecked] = useState(false);
  const saved = useRef(false);
  const operationId = useRef<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const dirty = name !== initial.current.name || description !== initial.current.description || [...permissions].sort().join('|') !== [...initial.current.permissions].sort().join('|');
  useEffect(() => () => controller.current?.abort(), []);
  const draft = useUnsavedChanges({ when: () => (dirty || busy) && !saved.current, onClose, title: '放弃未保存的角色修改？', pending: busy });
  const invalidate = () => { setImpact(null); setConfirmed(false); setError(stale ? staleMessage : null); };
  async function loadImpact(page = 1, recheck = false) {
    if (!baseline || busy || stale && !recheck) return;
    const request = new AbortController(); controller.current = request; setBusy(true); setError(null); setImpact(null); setConfirmed(false);
    try {
      const current = recheck ? await fetchPlatformRole(resolveAdminApiBaseUrl(), token, baseline.id, request.signal) : baseline;
      const result = await fetchRoleImpact(resolveAdminApiBaseUrl(), token, current.id, page, request.signal);
      if (request.signal.aborted) return;
      if (current.preset || result.revision !== current.revision) { setStale(true); setError(staleMessage); }
      else { setBaseline(current); setImpact(result); setStale(false); setRechecked(recheck || rechecked); }
    } catch (failure) { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '影响范围加载失败，请重试。'); }
    finally { if (!request.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (busy || stale || !name.trim() || !permissions.length) return;
    if (mode === 'edit' && !impact) { await loadImpact(); return; }
    if (mode === 'edit' && (!confirmed || impact?.revision !== baseline?.revision)) return;
    const request = new AbortController(); controller.current = request; setBusy(true); setError(null);
    try {
      if (mode !== 'edit') operationId.current ??= crypto.randomUUID();
      const result = await savePlatformRole(resolveAdminApiBaseUrl(), token, mode === 'edit' ? baseline!.id : null,
        { name: name.trim(), description: description.trim(), permissions, ...(mode === 'edit' ? { expectedVersion: baseline!.revision } : { operationId: operationId.current! }) }, request.signal);
      if (!request.signal.aborted) { saved.current = true; onSaved(result.id); }
    } catch (failure) { if (!request.signal.aborted) { setError(failure instanceof Error ? failure.message : '角色保存失败，请重试。'); setImpact(null); setConfirmed(false); if (mode === 'edit') setStale(true); } }
    finally { if (!request.signal.aborted) setBusy(false); }
  }
  const controls = <>
    <span className="mr-auto text-left text-xs text-muted-foreground">{dirty ? '有未保存的修改。保存后，在用户详情选择授权范围。' : '角色定义保存后，在用户详情选择授权范围。'}</span>
    <Button form="platform-role-form" type="submit" disabled={busy || stale || !name.trim() || !permissions.length || impact !== null && !confirmed}>{busy ? '正在处理…' : mode === 'edit' && !impact ? '查看影响并继续' : '保存角色'}</Button>
  </>;
  const form = <div className="grid gap-6 py-5">
    <form id="platform-role-form" className="grid gap-6" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error ? <AdminNotice tone="error" actions={stale ? <Button type="button" variant="outline" disabled={busy} onClick={() => void loadImpact(1, true)}>重新核对当前角色</Button> : undefined}>{error}</AdminNotice> : null}
      <div className="grid gap-4 sm:grid-cols-2"><label className="grid gap-2 text-sm">角色名称<Input aria-label="角色名称" required maxLength={40} disabled={busy} value={name} onChange={event => { setName(event.target.value); invalidate(); }} /></label>
        <label className="grid gap-2 text-sm">说明<Input aria-label="角色说明" maxLength={120} disabled={busy} value={description} onChange={event => { setDescription(event.target.value); invalidate(); }} /></label></div>
      {mode === 'copy' && role && role.permissions.some(key => !allowed.has(key)) ? <AdminNotice tone="info">此副本仅保留允许自定义的功能，平台管理等专用能力不会复制。请核对所需功能。</AdminNotice> : null}
      <PermissionGroups catalog={catalog} selected={permissions} disabled={busy} onChange={(key, checked) => { setPermissions(current => checked ? [...current, key] : current.filter(item => item !== key)); invalidate(); }} />
    </form>
    {rechecked && baseline ? <section className="grid gap-2 border-t border-border pt-4 text-sm" aria-label="当前角色核对"><h2 className="font-semibold">当前服务器角色</h2><p>{baseline.name} · 版本 <span className="font-mono">{baseline.revision}</span> · 关联用户 <span className="font-mono">{baseline.memberCount ?? '未取得'}</span></p><p>{catalog.filter(item => baseline.permissions.includes(item.key)).map(item => item.label).join('、')}</p><p className="text-muted-foreground">草稿已保留，请对照当前角色重新核对本次修改。</p></section> : null}
    {impact ? <section className="grid gap-3 border-t border-border pt-4 [overflow-wrap:anywhere]" aria-label="角色变更影响"><h2 ref={impactHeading} tabIndex={-1} className="text-base font-semibold">本次变更影响 {impact.total} 项用户授权</h2><p className="text-sm text-muted-foreground">角色版本 <span className="font-mono">{impact.revision}</span>，保存时再次核验。账号有效功能与范围将按新角色重新计算。</p>
      {impact.items.length ? <ul className="divide-y divide-border text-sm">{impact.items.map(item => <li className="flex justify-between gap-4 py-2" key={item.id}><span>{item.user.displayName || item.user.loginUsername}<span className="ml-2 font-mono text-xs text-muted-foreground">{item.user.loginUsername}</span></span><span>{scopeLabels[item.scopeType]}{item.scopeType === 'class' && item.scopeId ? ` · ${item.scopeId}` : ''} · {item.user.status === 'active' ? '已启用' : '已停用'}</span></li>)}</ul> : <p className="text-sm text-muted-foreground">当前没有用户使用此角色。</p>}
      {impact.total > impact.pageSize && <FixedPagePagination label="角色变更影响分页" page={impact.page} pageSize={impact.pageSize}
        total={impact.total} isPending={busy} onPageSelect={value => void loadImpact(value)} />}
      <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="确认角色变更影响" disabled={busy || stale} checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} /><span>我已核对受影响用户，确认调整此角色的功能。</span></label></section> : null}
    {!inDialog && <div className="sticky bottom-0 flex items-center justify-end gap-3 border-t border-border bg-card py-3">{controls}</div>}
  </div>;
  return <>{inDialog ? <AdminDialog open title={title} size="wide" pending={busy} returnFocusId={returnFocusId} onOpenChange={open => { if (!open) draft.close(); }}
    footer={<><Button variant="outline" disabled={busy} onClick={draft.close}>{returnFocusId ? '取消' : '返回角色列表'}</Button>{controls}</>}>{form}</AdminDialog>
    : <><AdminPageHeader title={title} action={<Button variant="outline" disabled={busy} onClick={draft.close}>返回角色列表</Button>} />{form}</>}
    {draft.confirmation}</>;
}
