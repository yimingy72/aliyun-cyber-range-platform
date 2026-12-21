'use client';

import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';
import dynamic from 'next/dynamic';
import { AdminRouteLink } from './shared/admin-route-link';
import { MoreHorizontal } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AdminActionNotice } from './shared/admin-action-notice';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { fetchPermissionCatalog, fetchPlatformRolesPage, permissionCatalogCacheKey, roleDescription, type PlatformRole } from '@/lib/platform-accounts-api';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';

const RoleEditor = dynamic(() => import('./authorization-role-detail-screen').then(module => module.RoleEditor));
const DeleteRoleDialog = dynamic(() => import('./authorization-role-delete-dialog').then(module => module.DeleteRoleDialog));

const columns: readonly AdminDataColumn[] = [
  { id: 'name', label: '角色名称', priority: 'primary', width: '18%', minWidth: '9rem' },
  { id: 'type', label: '类型', priority: 'secondary', width: '8%', minWidth: '5rem' },
  { id: 'description', label: '角色描述', priority: 'tertiary', width: '28%', minWidth: '11rem' },
  { id: 'permissions', label: '权限', priority: 'secondary', width: '25%', minWidth: '11rem' },
  { id: 'members', label: '关联用户', priority: 'secondary', width: '10%', minWidth: '6rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '11%', minWidth: '7.5rem' },
];

type RoleListProps = { initialSearch?: string; initialType?: string; initialPage?: number; initialPageSize?: number };
export function AuthorizationRolesScreen(props: RoleListProps) {
  const context = usePlatformManagement();
  const workspaceId = useCloudWorkspace()?.workspace?.id;
  return <AuthorizationRolesContent key={JSON.stringify([context.source, workspaceId])} context={context} workspaceId={workspaceId} {...props} />;
}
function AuthorizationRolesContent({ context, workspaceId, initialSearch = '', initialType = 'all', initialPage = 1, initialPageSize }: RoleListProps & {
  context: ReturnType<typeof usePlatformManagement>;
  workspaceId?: string;
}) {
  const [search, setSearch] = useState(initialSearch);
  const [type, setType] = useState<'all' | 'preset' | 'custom'>(initialType === 'preset' || initialType === 'custom' ? initialType : 'all');
  const [page, setPage] = useState(initialPage);
  const { pageSize, setPageSize } = useAdminPageSize(initialPageSize);
  const [editor, setEditor] = useState<{ mode: 'create' } | { id: string; mode: 'edit' | 'copy' } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PlatformRole | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone?: 'info' } | null>(null);
  const catalog = useAdminData(fetchPermissionCatalog, context.isPlatformAdmin, permissionCatalogCacheKey, { revalidateOnMount: false });
  const returnTo = `/admin/workbench/roles?${new URLSearchParams({ search, type, page: String(page), pageSize: String(pageSize) })}`;
  useEffect(() => { if (initialPageSize === 20 || initialPageSize === 50 || initialPageSize === 100) setPageSize(initialPageSize); }, [initialPageSize, setPageSize]);
  useEffect(() => { if (context.isPlatformAdmin) window.history.replaceState(window.history.state, '', returnTo); }, [returnTo, context.isPlatformAdmin]);
  const loader = useCallback((base: string, token: string, signal: AbortSignal) => fetchPlatformRolesPage(base, token, { search: search.trim(), type, page, pageSize }, signal), [search, type, page, pageSize]);
  const { data, setData, error, reload } = useAdminData(loader, context.isPlatformAdmin);
  const refreshMissingRole = useCallback(() => {
    setDeleteTarget(null);
    setNotice({ message: '角色已不在当前目录。', tone: 'info' });
    setData(null);
    void reload();
  }, [reload, setData]);
  useEffect(() => { if (data) setPage(data.page); }, [data]);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权管理角色。</AdminNotice>;
  const editing = editor && editor.mode !== 'create' ? data?.items.find(role => role.id === editor.id) ?? null : null;
  const labels = new Map(catalog.data?.map(item => [item.key, item.label]));
  const pagination = getPagination(data?.total ?? 0, data?.page ?? page, pageSize);
  const roleLink = (role: PlatformRole) => `/admin/workbench/roles/${encodeURIComponent(role.id)}?${new URLSearchParams({ returnTo })}`;
  return <div className="admin-screen admin-pagination-screen"><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="角色权限"
      filters={<div className="flex max-w-full items-center gap-2 [&_.admin-list-search]:min-w-0">
        <AdminListSearch debounceSearch searchLabel="搜索角色" searchPlaceholder="角色名称或说明" searchValue={search} onSearchChange={value => { setSearch(value); setPage(1); }} />
        <Select value={type} onValueChange={value => { setType(value as typeof type); setPage(1); }}>
          <SelectTrigger aria-label="角色类型" className="w-30 shrink-0 sm:w-36"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">全部角色</SelectItem><SelectItem value="preset">预置角色</SelectItem><SelectItem value="custom">自定义角色</SelectItem></SelectContent>
        </Select>
      </div>}
      action={context.writable
        ? <Button id="role-create" disabled={!catalog.data} onClick={() => setEditor({ mode: 'create' })}>创建角色</Button>
        : <Button disabled>创建角色</Button>} />
    {!context.writable ? <AdminNotice className="mt-3" tone="info">当前环境仅供查看，尚未开放账号与角色修改。</AdminNotice> : null}
    <AdminActionNotice message={notice?.message ?? null} tone={notice?.tone} onDismiss={() => setNotice(null)} />
    {catalog.error && <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void catalog.reload()}>重试权限目录</Button>}>{catalog.error}</AdminNotice>}
    <AdminPaginatedList footer={<AdminPaginationControls label="角色分页" pageSize={pageSize} pagination={pagination} isTotalKnown={Boolean(data) && !error} isPending={!data && !error} onPageSelect={setPage}
      onPageSizeChange={value => { setPageSize(value); setPage(1); }} />}>
      <AdminDataTable label="角色列表" columns={columns}>{(tableColumns, visible) => error ? <AdminDataTableState columns={tableColumns} title="角色加载失败" description={error} variant="error" onRetry={() => void reload()} />
        : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={4} label="正在加载角色" />
          : data.items.length ? data.items.map(role => <TableRow key={role.id}>{visible.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <>
              <AdminDataTableText asChild><AdminRouteLink className="font-semibold underline-offset-4 hover:underline" href={roleLink(role)}>{role.name}</AdminRouteLink></AdminDataTableText>
              {!visible.some(item => item.id === 'type') && <div className="text-xs font-normal whitespace-normal text-muted-foreground">
                {role.preset ? '预置' : '自定义'} · {role.permissions.length} 项权限 · 关联用户 {role.memberCount ?? '未取得'}
              </div>}
              {!visible.some(item => item.id === 'description') && roleDescription(role) && <AdminDataTableText className="text-xs font-normal text-muted-foreground">{roleDescription(role)}</AdminDataTableText>}
            </> : null}
            {column.id === 'type' ? role.preset ? '预置' : '自定义' : null}
            {column.id === 'description' ? <AdminDataTableText>{roleDescription(role) || '—'}</AdminDataTableText> : null}
            {column.id === 'permissions' ? <AdminRouteLink className="block truncate underline-offset-4 hover:underline" href={roleLink(role) + '#permissions'} aria-label={`${role.name}，查看 ${role.permissions.length} 项权限明细`}>
              <span className="font-medium">{role.permissions.length} 项</span>{role.permissions.length > 0 && catalog.data ? ` · ${role.permissions.slice(0, 2).map(key => labels.get(key) ?? key).join('、')}${role.permissions.length > 2 ? '…' : ''}` : ''}
            </AdminRouteLink> : null}
            {column.id === 'members' ? <span className="font-mono tabular-nums">{role.memberCount ?? '未取得'}</span> : null}
            {column.id === 'actions' ? <div className="flex items-center gap-2">
              <Button id={`role-copy-${role.id}`} size="sm" variant="outline" disabled={!context.writable || !catalog.data}
                onClick={() => setEditor({ id: role.id, mode: 'copy' })}>复制</Button>
              {context.writable && !role.preset && <DropdownMenu><DropdownMenuTrigger asChild><Button id={`role-actions-${role.id}`} aria-label={`${role.name}更多操作`} size="icon-sm" variant="outline"><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem disabled={!catalog.data} onSelect={() => setEditor({ id: role.id, mode: 'edit' })}>编辑角色</DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleteTarget(role)}>删除角色</DropdownMenuItem>
                </DropdownMenuContent></DropdownMenu>
              }
            </div> : null}
          </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={tableColumns} title="没有匹配的角色" description="调整搜索条件，或创建自定义角色。" variant="empty" />}</AdminDataTable>
    </AdminPaginatedList>
    {deleteTarget && context.writable && context.session.token && <DeleteRoleDialog role={deleteTarget} token={context.session.token} workspaceId={workspaceId}
      onClose={() => setDeleteTarget(null)} onMissing={refreshMissingRole}
      onDeleted={name => { setDeleteTarget(null); setNotice({ message: `已删除角色「${name}」。` }); void reload(); }} />}
    {editor && (editor.mode === 'create' || (editing && (editor.mode === 'copy' || !editing.preset))) && context.writable && context.session.token && catalog.data &&
      <RoleEditor
        key={editor.mode === 'create' ? 'create' : `${editor.mode}:${editing!.id}`}
        mode={editor.mode}
        title={editor.mode === 'create' ? '创建角色' : editor.mode === 'copy' ? '复制角色' : '编辑角色'}
        role={editor.mode === 'create' ? null : editing}
        token={context.session.token}
        catalog={catalog.data}
        onClose={() => setEditor(null)}
        returnFocusId={editor.mode === 'create' ? 'role-create' : `role-${editor.mode === 'copy' ? 'copy' : 'actions'}-${editing!.id}`}
        onSaved={() => {
          const message = editor.mode === 'create' ? '角色已创建。' : editor.mode === 'copy' ? '角色副本已创建。' : '角色已保存。';
          setEditor(null);
          setNotice({ message });
          void reload();
        }}
      />}
  </section></div>;
}
