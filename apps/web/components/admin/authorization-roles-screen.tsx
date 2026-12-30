'use client';

import dynamic from 'next/dynamic';
import { MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { AdminApiError } from '@/lib/api-client';
import {
  fetchPermissionCatalog,
  fetchPlatformRole,
  fetchPlatformRolesPage,
  permissionCatalogCacheKey,
  roleDescription,
  type PlatformRole,
} from '@/lib/platform-accounts-api';
import { getErrorMessage } from '@/lib/ui-utils';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import type { RoleDetailFocusSection } from './authorization-role-detail-dialog';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { AdminActionNotice } from './shared/admin-action-notice';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  AdminDataTableText,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { useAbortController } from './shared/use-async-helpers';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';

const AuthorizationRoleDetailDialog = dynamic(() =>
  import('./authorization-role-detail-dialog').then((m) => m.AuthorizationRoleDetailDialog),
);
const RoleEditor = dynamic(() =>
  import('./authorization-role-detail-screen').then((m) => m.RoleEditor),
);
const DeleteRoleDialog = dynamic(() =>
  import('./authorization-role-delete-dialog').then((m) => m.DeleteRoleDialog),
);

const columns: readonly AdminDataColumn[] = [
  { id: 'name', label: '角色名称', priority: 'primary', width: '18%', minWidth: '9rem' },
  { id: 'type', label: '类型', priority: 'secondary', width: '8%', minWidth: '5rem' },
  { id: 'description', label: '角色描述', priority: 'tertiary', width: '28%', minWidth: '11rem' },
  { id: 'permissions', label: '权限', priority: 'secondary', width: '25%', minWidth: '11rem' },
  { id: 'members', label: '关联用户', priority: 'secondary', width: '10%', minWidth: '6rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '11%', minWidth: '7.5rem' },
];

const triggerFocusClass = [
  'cursor-pointer rounded-sm text-left underline-offset-4',
  'hover:text-primary hover:underline',
  'focus-visible:text-primary focus-visible:underline',
  'focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-ring',
].join(' ');

type RoleListProps = {
  initialSearch?: string;
  initialType?: string;
  initialPage?: number;
  initialPageSize?: number;
  initialRoleId?: string;
  initialEdit?: boolean;
  initialSaved?: boolean;
  initialAction?: string;
  initialCopyFrom?: string;
};

type RoleDetailState = {
  roleId: string;
  initialRole: PlatformRole | null;
  focusSection: RoleDetailFocusSection;
  returnFocusId?: string;
};

type RoleEditorState =
  | { mode: 'create'; returnFocusId?: string }
  | { mode: 'edit' | 'copy'; role: PlatformRole; returnFocusId?: string };

type PendingDeepLink = {
  roleId?: string;
  edit?: boolean;
  saved?: boolean;
  action?: string;
  copyFrom?: string;
};

function readInitialDeepLink(props: RoleListProps): PendingDeepLink | null {
  const urlQuery = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const roleId = props.initialRoleId || urlQuery?.get('roleId') || undefined;
  const edit = props.initialEdit ?? urlQuery?.get('edit') === '1';
  const saved = props.initialSaved ?? urlQuery?.get('saved') === '1';
  const action = props.initialAction || urlQuery?.get('action') || undefined;
  const copyFrom = props.initialCopyFrom || urlQuery?.get('copyFrom') || undefined;
  if (!roleId && !saved && action !== 'create' && !copyFrom) return null;
  return { roleId, edit, saved, action, copyFrom };
}

export function AuthorizationRolesScreen(props: RoleListProps) {
  const context = usePlatformManagement();
  const workspaceId = useCloudWorkspace()?.workspace?.id;
  return (
    <AuthorizationRolesContent
      key={JSON.stringify([context.source, workspaceId])}
      context={context}
      workspaceId={workspaceId}
      {...props}
    />
  );
}

function AuthorizationRolesContent({
  context,
  workspaceId,
  initialSearch = '',
  initialType = 'all',
  initialPage = 1,
  initialPageSize,
  initialRoleId,
  initialEdit,
  initialSaved,
  initialAction,
  initialCopyFrom,
}: RoleListProps & {
  context: ReturnType<typeof usePlatformManagement>;
  workspaceId?: string;
}) {
  const [search, setSearch] = useState(initialSearch);
  const [type, setType] = useState<'all' | 'preset' | 'custom'>(
    initialType === 'preset' || initialType === 'custom' ? initialType : 'all',
  );
  const [page, setPage] = useState(initialPage);
  const { pageSize, setPageSize } = useAdminPageSize(initialPageSize);
  const [detail, setDetail] = useState<RoleDetailState | null>(null);
  const [editor, setEditor] = useState<RoleEditorState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PlatformRole | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone?: 'info' } | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingDeepLink | null>(() =>
    readInitialDeepLink({ initialRoleId, initialEdit, initialSaved, initialAction, initialCopyFrom }),
  );
  const deepLinkPropKey = JSON.stringify([
    initialRoleId ?? '',
    Boolean(initialEdit),
    Boolean(initialSaved),
    initialAction ?? '',
    initialCopyFrom ?? '',
  ]);
  const lastDeepLinkPropKey = useRef(deepLinkPropKey);
  const { nextSignal: nextDeepLinkSignal, abort: abortDeepLink, clear: clearDeepLink } =
    useAbortController();

  const catalog = useAdminData(
    fetchPermissionCatalog,
    context.isPlatformAdmin,
    permissionCatalogCacheKey,
    { revalidateOnMount: false },
  );

  const returnTo = `/admin/workbench/roles?${new URLSearchParams({
    search,
    type,
    page: String(page),
    pageSize: String(pageSize),
  })}`;

  useEffect(() => {
    if (initialPageSize === 20 || initialPageSize === 50 || initialPageSize === 100) {
      setPageSize(initialPageSize);
    }
  }, [initialPageSize, setPageSize]);

  useEffect(() => {
    if (deepLinkPropKey === lastDeepLinkPropKey.current) return;
    lastDeepLinkPropKey.current = deepLinkPropKey;
    if (initialRoleId || initialSaved || initialAction === 'create' || initialCopyFrom) {
      setPendingLink({
        roleId: initialRoleId,
        edit: initialEdit,
        saved: initialSaved,
        action: initialAction,
        copyFrom: initialCopyFrom,
      });
    }
  }, [deepLinkPropKey, initialAction, initialCopyFrom, initialEdit, initialRoleId, initialSaved]);

  useEffect(() => {
    if (context.isPlatformAdmin && pendingLink === null) {
      window.history.replaceState(window.history.state, '', returnTo);
    }
  }, [returnTo, context.isPlatformAdmin, pendingLink]);

  useEffect(() => {
    if (!context.writable || !context.session.token) {
      setEditor(null);
      setDeleteTarget(null);
    }
  }, [context.writable, context.session.token]);

  useEffect(() => () => abortDeepLink(), [abortDeepLink]);

  const loader = useCallback(
    (base: string, token: string, signal: AbortSignal) =>
      fetchPlatformRolesPage(base, token, { search: search.trim(), type, page, pageSize }, signal),
    [search, type, page, pageSize],
  );
  const { data, setData, error, reload } = useAdminData(loader, context.isPlatformAdmin);

  const refreshMissingRole = useCallback(() => {
    setDetail(null);
    setDeleteTarget(null);
    setNotice({ message: '角色已不在当前目录。', tone: 'info' });
    setData(null);
    void reload();
  }, [reload, setData]);

  useEffect(() => {
    if (data) setPage(data.page);
  }, [data]);

  const token = context.session.token;
  const catalogReady = !context.writable || Boolean(catalog.data || catalog.error);

  useEffect(() => {
    if (!pendingLink || !context.ready || !context.isPlatformAdmin) return;
    const needsRole = Boolean(pendingLink.roleId || pendingLink.copyFrom);
    const needsCatalog = Boolean(
      pendingLink.action === 'create' || pendingLink.copyFrom || pendingLink.edit,
    );
    if (needsRole && !data && !error) return;
    if (needsCatalog && !catalogReady) return;

    const current = pendingLink;
    setPendingLink(null);
    window.history.replaceState(window.history.state, '', returnTo);
    if (current.saved) setNotice({ message: '角色已保存。' });

    const resolveRoleForEditor = (roleId: string, mode: 'edit' | 'copy', fallbackDetail: boolean) => {
      const matched = data?.items.find((role) => role.id === roleId) ?? null;
      const openResolved = (resolved: PlatformRole) => {
        if (context.writable && catalog.data && (mode === 'copy' || !resolved.preset)) {
          const prefix = mode === 'copy' ? 'role-copy' : 'role-name';
          setEditor({ mode, role: resolved, returnFocusId: matched ? `${prefix}-${resolved.id}` : undefined });
        } else if (fallbackDetail) {
          setDetail({
            roleId: resolved.id,
            initialRole: resolved,
            focusSection: 'overview',
            returnFocusId: matched ? `role-name-${resolved.id}` : undefined,
          });
        }
      };
      if (matched) {
        openResolved(matched);
        return;
      }
      if (!token) return;
      const controller = nextDeepLinkSignal();
      void fetchPlatformRole(resolveAdminApiBaseUrl(), token, roleId, controller.signal)
        .then((loaded) => {
          if (!controller.signal.aborted) openResolved(loaded);
        })
        .catch((failure) => {
          if (controller.signal.aborted) return;
          const isMissing = failure instanceof AdminApiError && failure.status === 404;
          setNotice({
            message: isMissing ? '角色已不在当前目录。' : getErrorMessage(failure, '角色加载失败，请重试。'),
            tone: 'info',
          });
        })
        .finally(() => clearDeepLink(controller));
    };

    if (current.roleId) {
      if (current.edit) {
        resolveRoleForEditor(current.roleId, 'edit', true);
      } else {
        const matched = data?.items.find((role) => role.id === current.roleId) ?? null;
        setDetail({
          roleId: current.roleId,
          initialRole: matched,
          focusSection: 'overview',
          returnFocusId: matched ? `role-name-${matched.id}` : undefined,
        });
      }
      return;
    }
    if (current.copyFrom) {
      resolveRoleForEditor(current.copyFrom, 'copy', false);
      return;
    }
    if (current.action === 'create' && context.writable && catalog.data) {
      setEditor({ mode: 'create', returnFocusId: 'role-create' });
    }
  }, [
    catalog.data,
    catalogReady,
    clearDeepLink,
    context.isPlatformAdmin,
    context.ready,
    context.writable,
    data,
    error,
    nextDeepLinkSignal,
    pendingLink,
    returnTo,
    token,
  ]);

  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权管理角色。</AdminNotice>;

  const labels = new Map(catalog.data?.map((item) => [item.key, item.label]));
  const pagination = getPagination(data?.total ?? 0, data?.page ?? page, pageSize);

  const openRoleDetail = (role: PlatformRole, focusSection: RoleDetailFocusSection, returnFocusId: string) => {
    setDetail({ roleId: role.id, initialRole: role, focusSection, returnFocusId });
  };

  return (
    <div className="admin-screen admin-pagination-screen">
      <section className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="角色权限"
          filters={
            <div className="flex max-w-full items-center gap-2 [&_.admin-list-search]:min-w-0">
              <AdminListSearch
                debounceSearch
                searchLabel="搜索角色"
                searchPlaceholder="角色名称或说明"
                searchValue={search}
                onSearchChange={(value) => { setSearch(value); setPage(1); }}
              />
              <Select value={type} onValueChange={(value) => { setType(value as typeof type); setPage(1); }}>
                <SelectTrigger aria-label="角色类型" className="w-30 shrink-0 sm:w-36">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部角色</SelectItem>
                  <SelectItem value="preset">预置角色</SelectItem>
                  <SelectItem value="custom">自定义角色</SelectItem>
                </SelectContent>
              </Select>
            </div>
          }
          action={
            context.writable ? (
              <Button id="role-create" disabled={!catalog.data} onClick={() => setEditor({ mode: 'create', returnFocusId: 'role-create' })}>
                创建角色
              </Button>
            ) : (
              <Button disabled>创建角色</Button>
            )
          }
        />
        {!context.writable ? (
          <AdminNotice className="mt-3" tone="info">当前环境仅供查看，尚未开放账号与角色修改。</AdminNotice>
        ) : null}
        <AdminActionNotice message={notice?.message ?? null} tone={notice?.tone} onDismiss={() => setNotice(null)} />
        {catalog.error ? (
          <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void catalog.reload()}>重试权限目录</Button>}>
            {catalog.error}
          </AdminNotice>
        ) : null}
        <AdminPaginatedList
          footer={
            <AdminPaginationControls
              label="角色分页"
              pageSize={pageSize}
              pagination={pagination}
              isTotalKnown={Boolean(data) && !error}
              isPending={!data && !error}
              onPageSelect={setPage}
              onPageSizeChange={(value) => { setPageSize(value); setPage(1); }}
            />
          }
        >
          <AdminDataTable label="角色列表" columns={columns}>
            {(tableColumns, visible) =>
              error ? (
                <AdminDataTableState columns={tableColumns} title="角色加载失败" description={error} variant="error" onRetry={() => void reload()} />
              ) : !data ? (
                <TableLoadingState columnCount={tableColumns.length} rowCount={4} label="正在加载角色" />
              ) : data.items.length ? (
                data.items.map((role) => {
                  const nameId = `role-name-${role.id}`;
                  const permsId = `role-perms-${role.id}`;
                  const previewPerms = role.permissions.length > 0 && catalog.data
                    ? ` · ${role.permissions.slice(0, 2).map((key) => labels.get(key) ?? key).join('、')}${role.permissions.length > 2 ? '…' : ''}`
                    : '';
                  return (
                    <TableRow key={role.id}>
                      {visible.map((column) => (
                        <AdminDataTableCell key={column.id} column={column}>
                          {column.id === 'name' ? (
                            <>
                              <AdminDataTableText asChild>
                                <button
                                  id={nameId}
                                  type="button"
                                  className={`max-w-full font-semibold ${triggerFocusClass}`}
                                  onClick={() => openRoleDetail(role, 'overview', nameId)}
                                >
                                  {role.name}
                                </button>
                              </AdminDataTableText>
                              {!visible.some((item) => item.id === 'type') ? (
                                <div className="text-xs font-normal whitespace-normal text-muted-foreground">
                                  {role.preset ? '预置' : '自定义'} · {role.permissions.length} 项权限 · 关联用户 {role.memberCount ?? '未取得'}
                                </div>
                              ) : null}
                              {!visible.some((item) => item.id === 'description') && roleDescription(role) ? (
                                <AdminDataTableText className="text-xs font-normal text-muted-foreground">
                                  {roleDescription(role)}
                                </AdminDataTableText>
                              ) : null}
                            </>
                          ) : null}
                          {column.id === 'type' ? (role.preset ? '预置' : '自定义') : null}
                          {column.id === 'description' ? <AdminDataTableText>{roleDescription(role) || '—'}</AdminDataTableText> : null}
                          {column.id === 'permissions' ? (
                            <AdminDataTableText asChild>
                              <button
                                id={permsId}
                                type="button"
                                className={`max-w-full ${triggerFocusClass}`}
                                aria-label={`${role.name}，查看 ${role.permissions.length} 项权限明细`}
                                onClick={() => openRoleDetail(role, 'permissions', permsId)}
                              >
                                <span className="font-medium">{role.permissions.length} 项</span>
                                {previewPerms}
                              </button>
                            </AdminDataTableText>
                          ) : null}
                          {column.id === 'members' ? <span className="font-mono tabular-nums">{role.memberCount ?? '未取得'}</span> : null}
                          {column.id === 'actions' ? (
                            <div className="flex items-center gap-2">
                              <Button
                                id={`role-copy-${role.id}`}
                                size="sm"
                                variant="outline"
                                disabled={!context.writable || !catalog.data}
                                onClick={() => setEditor({ mode: 'copy', role, returnFocusId: `role-copy-${role.id}` })}
                              >
                                复制
                              </Button>
                              {context.writable && !role.preset ? (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button id={`role-actions-${role.id}`} aria-label={`${role.name}更多操作`} size="icon-sm" variant="outline">
                                      <MoreHorizontal aria-hidden="true" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuItem
                                      disabled={!catalog.data}
                                      onSelect={() => setEditor({ mode: 'edit', role, returnFocusId: `role-actions-${role.id}` })}
                                    >
                                      编辑角色
                                    </DropdownMenuItem>
                                    <DropdownMenuItem variant="destructive" onSelect={() => setDeleteTarget(role)}>
                                      删除角色
                                    </DropdownMenuItem>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              ) : null}
                            </div>
                          ) : null}
                        </AdminDataTableCell>
                      ))}
                    </TableRow>
                  );
                })
              ) : (
                <AdminDataTableState columns={tableColumns} title="没有匹配的角色" description="调整搜索条件，或创建自定义角色。" variant="empty" />
              )
            }
          </AdminDataTable>
        </AdminPaginatedList>

        {detail && token ? (
          <AuthorizationRoleDetailDialog
            key={`${detail.roleId}:${detail.focusSection}`}
            roleId={detail.roleId}
            initialRole={detail.initialRole}
            catalog={catalog.data}
            catalogError={catalog.error}
            onRetryCatalog={() => void catalog.reload()}
            token={token}
            writable={context.writable}
            initialFocusSection={detail.focusSection}
            returnFocusId={detail.returnFocusId}
            onClose={() => setDetail(null)}
            onMissing={refreshMissingRole}
            onCopy={context.writable ? (targetRole) => {
              const focusId = detail.returnFocusId ?? `role-name-${targetRole.id}`;
              setDetail(null);
              setEditor({ mode: 'copy', role: targetRole, returnFocusId: focusId });
            } : undefined}
            onEdit={context.writable ? (targetRole) => {
              const focusId = detail.returnFocusId ?? `role-name-${targetRole.id}`;
              setDetail(null);
              setEditor({ mode: 'edit', role: targetRole, returnFocusId: focusId });
            } : undefined}
            onDelete={context.writable ? (targetRole) => {
              setDetail(null);
              setDeleteTarget(targetRole);
            } : undefined}
          />
        ) : null}

        {deleteTarget && context.writable && token ? (
          <DeleteRoleDialog
            role={deleteTarget}
            token={token}
            workspaceId={workspaceId}
            onClose={() => setDeleteTarget(null)}
            onMissing={refreshMissingRole}
            onDeleted={(name) => {
              setDeleteTarget(null);
              setNotice({ message: `已删除角色「${name}」。` });
              void reload();
            }}
          />
        ) : null}

        {editor
        && (editor.mode === 'create' || editor.mode === 'copy' || !editor.role.preset)
        && context.writable
        && token
        && catalog.data ? (
          <RoleEditor
            key={editor.mode === 'create' ? 'create' : `${editor.mode}:${editor.role.id}`}
            mode={editor.mode}
            inDialog
            title={editor.mode === 'create' ? '创建角色' : editor.mode === 'copy' ? '复制角色' : '编辑角色'}
            role={editor.mode === 'create' ? null : editor.role}
            token={token}
            catalog={catalog.data}
            onClose={() => setEditor(null)}
            returnFocusId={editor.returnFocusId}
            onSaved={() => {
              const message = editor.mode === 'create' ? '角色已创建。' : editor.mode === 'copy' ? '角色副本已创建。' : '角色已保存。';
              setEditor(null);
              setNotice({ message });
              void reload();
            }}
          />
        ) : null}
      </section>
    </div>
  );
}
