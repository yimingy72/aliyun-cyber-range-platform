'use client';

import { AdminRouteLink } from './shared/admin-route-link';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { teachingClassHref } from '@/lib/platform-management-navigation';
import { fetchTeachingTeacherAccounts, hasTeachingPermission, type TeachingTeacherAccount } from '@/lib/teaching-api';
import { ADMIN_PAGE_SIZE_OPTIONS, AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';

import { ContentActivity } from './shared/content-activity';
import type { TeacherAccountAction } from './teaching-teacher-account-dialog';
import styles from './teaching-lists.module.css';

const TeacherAccountDialog = dynamic(() => import('./teaching-teacher-account-dialog').then(module => module.TeacherAccountDialog),
  { loading: () => <ContentActivity label="正在打开教师账号操作" /> });

const columns: readonly AdminDataColumn[] = [
  { id: 'name', label: '教师姓名', priority: 'primary', width: '18%', minWidth: '7rem' },
  { id: 'username', label: '用户名', priority: 'secondary', width: '22%', minWidth: '8.5rem' },
  { id: 'classes', label: '负责班级', priority: 'primary', width: '38%', minWidth: '11rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '12%', minWidth: '7.5rem' },
];

export function TeachingTeachersScreen() {
  const context = useTeachingWorkspaceScope();
  return <TeacherAccounts key={context.source} context={context} />;
}

function TeacherAccounts({ context }: { context: ReturnType<typeof useTeachingWorkspaceScope> }) {
  const { session, workspace, profile } = context;
  const workspaceId = workspace?.id;
  const allowed = context.canLoad && hasTeachingPermission(profile, 'teaching.teacher.manage', workspaceId);
  const writable = allowed && context.writableWorkspace;
  const params = useSearchParams();
  const search = (params.get('search') ?? '').slice(0, 192);
  const rawStatus = params.get('status');
  const status = rawStatus === 'active' || rawStatus === 'disabled' ? rawStatus : 'all';
  const rawPage = Number(params.get('page'));
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? Math.min(rawPage, 100000) : 1;
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.find(size => size === Number(params.get('pageSize'))) ?? preferredSize;
  const returnTo = `/admin/teaching/teachers${params.size ? `?${params}` : ''}`;
  const updateFilters = useCallback((nextPage: number, changes?: Record<string, string>) => {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes ?? {})) {
      if (value && !(key === 'status' && value === 'all')) next.set(key, value);
      else next.delete(key);
    }
    if (nextPage > 1) next.set('page', String(nextPage));
    else next.delete('page');
    window.history.replaceState(null, '', `/admin/teaching/teachers${next.size ? `?${next}` : ''}`);
  }, [params]);
  const [action, setAction] = useState<TeacherAccountAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { data, error, reload } = useAdminData(useCallback((base: string, token: string, signal: AbortSignal) =>
    fetchTeachingTeacherAccounts(base, token, { workspaceId, signal, search, status: status === 'all' ? undefined : status, page, pageSize }),
  [workspaceId, search, status, page, pageSize]), allowed);
  useEffect(() => {
    if (data?.page === page && data.pageSize === pageSize && page > 1 && !data.items.length && !data.pending.length) {
      const lastPage = Math.max(1, Math.ceil(data.total / pageSize));
      if (lastPage < page) updateFilters(lastPage);
    }
  }, [data, page, pageSize, updateFilters]);

  return <div className="admin-screen admin-pagination-screen"><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="教师管理"
      filters={<>
        <AdminListSearch debounceSearch searchLabel="搜索教师" searchPlaceholder="搜索教师姓名或用户名" searchValue={search}
          onSearchChange={value => updateFilters(1, { search: value })} />
        <Select value={status} onValueChange={value => updateFilters(1, { status: value })}>
          <SelectTrigger aria-label="教师状态"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">全部状态</SelectItem><SelectItem value="active">已启用</SelectItem><SelectItem value="disabled">已禁用</SelectItem></SelectContent>
        </Select>
      </>}
      action={writable && <Button id="create-teaching-teacher" onClick={() => setAction({ kind: 'create' })}>新建教师</Button>} />
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    <AdminPaginatedList className={styles.list} scrollKey={returnTo} rowsReady={Boolean(data) && !error} footer={<AdminPaginationControls label="教师分页" pagination={getPagination(data?.total ?? 0, page, pageSize)}
      pageSize={pageSize} onPageSizeChange={value => { setPageSize(value); updateFilters(1, { pageSize: String(value) }); }} onPageSelect={updateFilters}
      isTotalKnown={Boolean(data) && !error} isPending={!data && allowed && !error} />}>
      <AdminDataTable label="教师" columns={columns}>{tableColumns => <>
        {!allowed ? <AdminDataTableState columns={tableColumns} title="教师管理不可用" description="请确认账号授权与当前管理范围。" variant="empty" />
        : error ? <AdminDataTableState columns={tableColumns} title="教师列表加载失败" description={error} variant="error" onRetry={() => void reload()} />
        : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载教师" />
        : !data.items.length && !data.pending.length ? <AdminDataTableState columns={tableColumns} title={search || status !== 'all' ? '没有符合条件的教师' : '还没有教师账号'} description={search || status !== 'all' ? '请调整搜索或状态筛选。' : '新建后可在班级页面分配任课老师。'} variant="empty" />
        : <>
          {data.pending.map(operation => <TeacherRow key={operation.id} name={operation.username} username={operation.username}
            status={operation.requiresReview ? '待核验' : '处理中'} columns={tableColumns}
            actions={<Button id={`teacher-receipt-${operation.id}`} size="sm" variant="outline" onClick={() => setAction({ kind: 'receipt', operationId: operation.id })}>查看进度</Button>} />)}
          {data.items.map(teacher => <TeacherRow key={teacher.id} name={teacher.displayName || teacher.username} username={teacher.username}
            classes={teacher.classes} classHref={id => hasTeachingPermission(profile, 'teaching.class.read', workspaceId, id) ? teachingClassHref(id, returnTo) : undefined}
            status={teacher.pending ? '处理中' : teacher.status === 'active' ? '已启用' : '已禁用'} columns={tableColumns}
            actions={<div className="flex items-center gap-2 whitespace-nowrap">
              {teacher.pending && teacher.operationId ? <Button id={`teacher-pending-${teacher.id}`} size="sm" variant="outline" onClick={() => setAction({ kind: 'receipt', operationId: teacher.operationId!, triggerId: `teacher-pending-${teacher.id}` })}>查看进度</Button> : null}
              {writable && teacher.actions.edit ? <Button id={`teacher-edit-${teacher.id}`} size="sm" variant="outline" onClick={() => setAction({ kind: 'edit', teacher })}>编辑</Button> : null}
              {teacher.operationId && !teacher.pending || writable && (teacher.actions.reset || teacher.actions.enable || teacher.actions.disable) ? <DropdownMenu>
                <DropdownMenuTrigger asChild><Button id={`teacher-more-${teacher.id}`} size="icon-sm" variant="ghost" aria-label={`教师“${teacher.displayName || teacher.username}”的更多操作`}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {writable && teacher.actions.reset ? <DropdownMenuItem onSelect={() => setAction({ kind: 'password', teacher })}>重置密码</DropdownMenuItem> : null}
                  {writable && (teacher.actions.enable || teacher.actions.disable) ? <DropdownMenuItem variant={teacher.actions.disable ? 'destructive' : 'default'} onSelect={() => setAction({ kind: 'status', teacher })}>{teacher.actions.disable ? '禁用账号' : '启用账号'}</DropdownMenuItem> : null}
                  {teacher.operationId && !teacher.pending ? <DropdownMenuItem onSelect={() => setAction({ kind: 'receipt', operationId: teacher.operationId!, triggerId: `teacher-more-${teacher.id}` })}>最近操作</DropdownMenuItem> : null}
                </DropdownMenuContent>
              </DropdownMenu> : null}
            </div>} />)}
        </>}
      </>}</AdminDataTable>
    </AdminPaginatedList>
    {action && session.token && workspaceId && allowed ? <TeacherAccountDialog action={action} token={session.token} workspaceId={workspaceId}
      writable={writable} onClose={() => setAction(null)} onUpdate={() => void reload()} onNotice={setNotice} /> : null}
  </section></div>;
}

function TeacherRow({ name, username, classes, classHref, status, actions, columns: tableColumns }: {
  name?: string; username?: string; classes?: TeachingTeacherAccount['classes']; classHref?: (id: string) => string | undefined; status: string;
  actions: React.ReactNode; columns: readonly AdminDataColumn[];
}) {
  const tone = status === '已启用' ? 'success' : status === '已禁用' ? 'neutral' : 'warning';
  const firstClass = classes?.[0];
  const firstHref = firstClass && classHref?.(firstClass.id);
  const badge = <span className={`admin-pill admin-pill-${tone}`}>{status}</span>;
  return <TableRow>{tableColumns.map(column => <AdminDataTableCell key={column.id} column={column}>
    {column.id === 'name' && <>
      <AdminDataTableText>{name || '—'}</AdminDataTableText>
      <div className="grid justify-items-start gap-1 @min-[45rem]:hidden">
        {username !== name && <span className="font-mono text-xs text-muted-foreground whitespace-normal wrap-anywhere">{username}</span>}
        {badge}
      </div>
    </>}
    {column.id === 'username' && <AdminDataTableText className="font-mono">{username || '—'}</AdminDataTableText>}
    {column.id === 'classes' && (firstClass ? <div className="flex min-w-0 items-center gap-2">
      <div className={classes && classes.length > 1 ? 'hidden min-w-0 @min-[45rem]:block' : 'min-w-0'}>
        {firstHref ? <AdminRouteLink className="block truncate admin-list-link" href={firstHref} title={firstClass.name}>{firstClass.name}</AdminRouteLink>
          : <AdminDataTableText>{firstClass.name}</AdminDataTableText>}
      </div>
      {classes && classes.length > 1 && <DropdownMenu>
        <DropdownMenuTrigger asChild><Button size="sm" variant="outline" className="shrink-0" aria-label={`查看${name}负责的全部 ${classes.length} 个班级`}>共 {classes.length} 班<ChevronDown aria-hidden="true" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="start" collisionPadding={12} className="w-max max-w-[min(24rem,calc(100vw-2rem))]">
          <ClassChoices classes={classes} classHref={classHref} />
        </DropdownMenuContent>
      </DropdownMenu>}
    </div> : '—')}
    {column.id === 'status' && badge}
    {column.id === 'actions' && actions}
  </AdminDataTableCell>)}</TableRow>;
}

function ClassChoices({ classes, classHref }: { classes: TeachingTeacherAccount['classes']; classHref?: (id: string) => string | undefined }) {
  return classes.map(item => {
    const href = classHref?.(item.id);
    return href ? <DropdownMenuItem key={item.id} asChild><AdminRouteLink className="whitespace-normal wrap-anywhere" href={href}>{item.name}</AdminRouteLink></DropdownMenuItem>
      : <DropdownMenuItem key={item.id} className="whitespace-normal wrap-anywhere" disabled>{item.name}</DropdownMenuItem>;
  });
}
