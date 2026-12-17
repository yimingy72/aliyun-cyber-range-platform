'use client';

import { AdminRouteLink } from './shared/admin-route-link';
import { useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { renamePlatformImage, updateRangeTemplate } from '@/lib/admin-api';
import { canAccessAdminPath, canUseRangePermission } from '@/lib/admin-modules';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import type { ManagedWorkbenchInstance, WorkbenchImage, WorkbenchTemplate } from '@/lib/workbench-api';
import { InstancePowerMenu } from './instance-power-menu';
import { ImageRenameDialog, TemplateMetadataDialog } from './resource-metadata-dialogs';
import { AdminActionNotice } from './shared/admin-action-notice';
import { useAdminSession } from './use-admin-session';

type Access = { profile: AdminProfile; workspace: CloudWorkspaceView; apiBaseUrl: string; returnTo: string };

export function WorkbenchInstanceActions({ row, href, access, onChanged }: {
  row: ManagedWorkbenchInstance; href: string; access: Access; onChanged: () => void;
}) {
  const { apiBaseUrl, profile, workspace } = access;
  const { token } = useAdminSession();
  const actionChanged = useRef(false);
  const range = row.instanceMode === 'range';
  const permission = range ? 'range.orchestration.control' : 'range.instance.control';
  const canUsePower = canUseRangePermission(profile, permission, { workspaceId: workspace.id })
    && row.source === 'private' && (row.cloudProvider ?? workspace.provider) !== 'tencent_cloud' && workspace.capabilities?.powerControl !== false && !workspace.isReadOnly;
  const rangeListHref = `/admin/ranges?${new URLSearchParams({ owner: 'all', instanceId: row.id, returnTo: access.returnTo })}`;
  const rangeListAction = <DropdownMenuItem asChild><AdminRouteLink href={rangeListHref}>查看编排实例操作</AdminRouteLink></DropdownMenuItem>;
  return <div className="inline-flex flex-nowrap items-center gap-1">
    <Button asChild size="sm" variant="outline"><AdminRouteLink href={href}>{range ? '查看详情' : '查看实例'}</AdminRouteLink></Button>
    {canUsePower ? <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={token}
      scopeKey={`${profile.id}:${workspace.id}`} target={{ kind: row.instanceMode, id: row.id }}
      name={row.name} label="更多" iconOnly sources={[row]}
      onChanged={() => { actionChanged.current = true; }}
      onDialogClosed={() => {
        if (!actionChanged.current) return;
        actionChanged.current = false;
        onChanged();
      }}>
      {range ? rangeListAction : <DropdownMenuItem asChild><AdminRouteLink href={href}>查看单实例操作</AdminRouteLink></DropdownMenuItem>}
    </InstancePowerMenu> : range ? <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size="icon-sm" variant="outline" aria-label={`更多操作 ${row.name}`}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">{rangeListAction}</DropdownMenuContent>
    </DropdownMenu> : null}
  </div>;
}

export function workbenchTemplateHref(row: WorkbenchTemplate, returnTo: string) {
  return `/admin/scenarios/${encodeURIComponent(row.id)}?${new URLSearchParams({ returnTo })}`;
}

export function workbenchImageHref(row: WorkbenchImage, returnTo: string) {
  return `/admin/image-center?${new URLSearchParams({ view: row.owned ? 'mine' : 'platform', assetId: row.id, returnTo })}`;
}

export function WorkbenchMaterialActions({ row, access, onSaved }: {
  row: WorkbenchTemplate | WorkbenchImage; access: Access;
  onSaved: (patch: { name: string; description?: string | null; revision?: number }) => void;
}) {
  const { apiBaseUrl, profile, workspace, returnTo } = access;
  const session = useAdminSession();
  const [draft, setDraft] = useState<{ name: string; description: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const template = 'status' in row ? row : null;
  const image = 'enabled' in row ? row : null;
  const context = { workspaceId: workspace.id };
  const canEdit = !workspace.isReadOnly && (template
    ? template.owned && typeof template.revision === 'number' && canUseRangePermission(profile, 'range.template.write', context)
    : image && (image.owned || image.visibility === 'platform') && !image.importing && canUseRangePermission(profile, 'range.image.write', context));
  const canLaunch = image && image.enabled && image.sourceSnapshotAvailable && !workspace.isReadOnly && workspace.capabilities?.provisioning
    && canUseRangePermission(profile, 'range.instance.create', context) && canAccessAdminPath(profile, '/admin/instances', context);
  const canLaunchTemplate = template && (template.owned || template.status === 'published') && !workspace.isReadOnly
    && workspace.capabilities?.provisioning && (workspace.capabilities.rangeProvisioning ?? (workspace.provider === 'alibaba_cloud' || workspace.provider === 'openstack'))
    && canUseRangePermission(profile, 'range.orchestration.create', context);
  const returnFocusId = `home-resource-actions-${row.id}`;
  const templateListQuery = template ? new URLSearchParams({ view: template.owned ? 'mine' : 'platform', templateId: template.id, returnTo }) : null;

  async function save() {
    if (!draft || !canEdit || !session.token || pending) return;
    const name = draft.name.trim();
    if (!name) { setError(template ? '请输入靶场名。' : '请输入镜像名。'); return; }
    const description = draft.description.trim();
    if (name === row.name && (!template || description === (row.description ?? ''))) { setDraft(null); return; }
    setPending(true);
    setError(null);
    try {
      if (template && typeof template.revision === 'number') {
        const saved = await updateRangeTemplate(apiBaseUrl, session.token, template.id, { name, description, expectedRevision: template.revision });
        onSaved({ name: saved.name ?? name, description: saved.description, revision: saved.revision });
      } else if (image) {
        const saved = await renamePlatformImage(apiBaseUrl, session.token, image.id, name);
        onSaved({ name: saved.displayName });
      }
      setDraft(null);
      setNotice(template ? '靶场信息已保存。' : '镜像名称已保存。');
    } catch (failure) {
      if (isUnauthorizedAdminError(failure)) session.logout();
      else setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
    } finally { setPending(false); }
  }

  const dialog = { pending, error, returnFocusId, onClose: () => setDraft(null), onSave: () => void save() };
  return <div className="inline-flex flex-nowrap items-center gap-1">
    {template ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={workbenchTemplateHref(template, returnTo)}>
      {canEdit ? '进入编排' : '查看拓扑'}
    </AdminRouteLink></Button> : null}
    {image && canLaunch ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={`/admin/instances?${new URLSearchParams({
      create: '1', platformImageAssetId: image.id, returnTo,
    })}`}>创建实例</AdminRouteLink></Button> : image ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={workbenchImageHref(image, returnTo)}>查看镜像</AdminRouteLink></Button> : null}
    {template || canEdit || canLaunch ? <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size="icon-sm" variant="outline" id={returnFocusId}
        aria-label={`更多操作 ${row.name}`}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={event => {
        if (document.querySelector('[role=\"dialog\"][data-state=\"open\"]')) event.preventDefault();
      }}>
        {canEdit ? <DropdownMenuItem onSelect={() => { setError(null); setDraft({ name: row.name, description: row.description ?? '' }); }}>
          {template ? '编辑信息' : '重命名'}
        </DropdownMenuItem> : null}
        {canLaunchTemplate && templateListQuery ? <DropdownMenuItem asChild><AdminRouteLink href={`/admin/scenarios?${templateListQuery}&action=launch`}>创建实例</AdminRouteLink></DropdownMenuItem> : null}
        {templateListQuery ? <DropdownMenuItem asChild><AdminRouteLink href={`/admin/scenarios?${templateListQuery}`}>查看拓扑操作</AdminRouteLink></DropdownMenuItem> : null}
        {image && canLaunch ? <DropdownMenuItem asChild><AdminRouteLink href={workbenchImageHref(image, returnTo)}>查看镜像操作</AdminRouteLink></DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu> : null}
    {draft && template ? <TemplateMetadataDialog {...dialog} draft={draft} onChange={setDraft} /> : null}
    {draft && image ? <ImageRenameDialog {...dialog} name={draft.name} onChange={name => setDraft({ ...draft, name })} /> : null}
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
  </div>;
}
