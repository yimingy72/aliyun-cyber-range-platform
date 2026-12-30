'use client';

import { MoreHorizontal } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableRow } from '@/components/ui/table';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { teachingClassHref } from '@/lib/platform-management-navigation';
import {
  bindClassTeacher,
  fetchTeachingTeacherAccounts,
  hasTeachingPermission,
  unbindClassTeacher,
  type TeachingClass,
  type TeachingTeacherAccount,
} from '@/lib/teaching-api';
import { replaceUrlQuery } from '@/lib/ui-utils';
import { ADMIN_PAGE_SIZE_OPTIONS, AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  AdminDataTableText,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { ContentActivity } from './shared/content-activity';
import { PasswordViewDialog } from './shared/password-view-dialog';
import { TableLoadingState } from './shared/table-loading-state';
import { TeachingInlineClassPopover } from './teaching-inline-class-popover';
import styles from './teaching-lists.module.css';
import type { TeacherAccountAction } from './teaching-teacher-account-dialog';
import { useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';

const TeacherAccountDialog = dynamic(
  () => import('./teaching-teacher-account-dialog').then((module) => module.TeacherAccountDialog),
  { loading: () => <ContentActivity label="正在打开教师账号操作" /> },
);
const TeachingClassDetailDialog = dynamic(() =>
  import('./teaching-class-detail-dialog').then((module) => module.TeachingClassDetailDialog),
);

const columns: readonly AdminDataColumn[] = [
  { id: 'name', label: '教师姓名', priority: 'primary', width: '18%', minWidth: '7.5rem' },
  { id: 'username', label: '用户名', priority: 'secondary', width: '20%', minWidth: '8.5rem' },
  { id: 'classes', label: '负责班级', priority: 'primary', width: '36%', minWidth: '6.5rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: '10%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '8rem' },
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
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.find((size) => size === Number(params.get('pageSize'))) ?? preferredSize;
  const returnTo = `/admin/teaching/teachers${params.size ? `?${params}` : ''}`;

  const updateFilters = useCallback(
    (nextPage: number, changes?: Record<string, string>) => {
      const next = new URLSearchParams(params.toString());
      for (const [key, value] of Object.entries(changes ?? {})) {
        if (value && !(key === 'status' && value === 'all')) next.set(key, value);
        else next.delete(key);
      }
      if (nextPage > 1) next.set('page', String(nextPage));
      else next.delete('page');
      replaceUrlQuery('/admin/teaching/teachers', next);
    },
    [params],
  );

  const [action, setAction] = useState<TeacherAccountAction | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<{
    teacher: TeachingTeacherAccount;
    returnFocusId: string;
  } | null>(null);
  const [classModal, setClassModal] = useState<{
    id: string;
    name: string;
    returnFocusId?: string;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { data, error, reload } = useAdminData(
    useCallback(
      (base: string, token: string, signal: AbortSignal) =>
        fetchTeachingTeacherAccounts(base, token, {
          workspaceId,
          signal,
          search,
          status: status === 'all' ? undefined : status,
          page,
          pageSize,
        }),
      [workspaceId, search, status, page, pageSize],
    ),
    allowed,
  );

  const canManageClasses = writable && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId);
  const classCatalog = useTeachingClassCatalog(
    workspaceId,
    'current',
    allowed && hasTeachingPermission(profile, 'teaching.class.read', workspaceId),
  );
  const workspaceClasses: TeachingClass[] = (classCatalog.data ?? []).filter(
    (row) => row.cloudWorkspaceId === workspaceId,
  );

  async function addTeacherClass(teacher: TeachingTeacherAccount, classId: string) {
    if (!session.token || !workspaceId) return;
    await bindClassTeacher(resolveAdminApiBaseUrl(), session.token, classId, teacher.id, { workspaceId });
    await Promise.all([reload(), classCatalog.reload()]);
    const className = workspaceClasses.find((item) => item.id === classId)?.name;
    setNotice(className ? `已将“${teacher.displayName || teacher.username}”分配至“${className}”。` : '已添加负责班级。');
  }

  async function removeTeacherClass(teacher: TeachingTeacherAccount, classId: string) {
    if (!session.token || !workspaceId) return;
    await unbindClassTeacher(resolveAdminApiBaseUrl(), session.token, classId, teacher.id, teacher.id === profile?.id, {
      workspaceId,
    });
    await Promise.all([reload(), classCatalog.reload()]);
    const className =
      teacher.classes.find((item) => item.id === classId)?.name ??
      workspaceClasses.find((item) => item.id === classId)?.name;
    setNotice(className ? `已将“${teacher.displayName || teacher.username}”移出“${className}”。` : '已移出负责班级。');
  }

  useEffect(() => {
    if (data?.page === page && data.pageSize === pageSize && page > 1 && !data.items.length && !data.pending.length) {
      const lastPage = Math.max(1, Math.ceil(data.total / pageSize));
      if (lastPage < page) updateFilters(lastPage);
    }
  }, [data, page, pageSize, updateFilters]);

  return (
    <div className="admin-screen admin-pagination-screen">
      <section className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="教师管理"
          filters={
            <>
              <AdminListSearch
                debounceSearch
                searchLabel="搜索教师"
                searchPlaceholder="搜索教师姓名或用户名"
                searchValue={search}
                onSearchChange={(value) => updateFilters(1, { search: value })}
              />
              <Select value={status} onValueChange={(value) => updateFilters(1, { status: value })}>
                <SelectTrigger aria-label="教师状态">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部状态</SelectItem>
                  <SelectItem value="active">已启用</SelectItem>
                  <SelectItem value="disabled">已禁用</SelectItem>
                </SelectContent>
              </Select>
            </>
          }
          action={
            writable ? (
              <Button id="create-teaching-teacher" onClick={() => setAction({ kind: 'create' })}>
                新建教师
              </Button>
            ) : null
          }
        />
        <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
        <AdminPaginatedList
          className={`${styles.list} ${styles.teachers}`}
          scrollKey={returnTo}
          rowsReady={Boolean(data) && !error}
          footer={
            <AdminPaginationControls
              label="教师分页"
              pagination={getPagination(data?.total ?? 0, page, pageSize)}
              displayTotal={(data?.total ?? 0) + (data?.pending.length ?? 0)}
              pageSize={pageSize}
              onPageSizeChange={(value) => {
                setPageSize(value);
                updateFilters(1, { pageSize: String(value) });
              }}
              onPageSelect={updateFilters}
              isTotalKnown={Boolean(data) && !error}
              isPending={!data && allowed && !error}
            />
          }
        >
          <AdminDataTable label="教师" columns={columns}>
            {(tableColumns) => (
              <>
                {!allowed ? (
                  <AdminDataTableState
                    columns={tableColumns}
                    title="教师管理不可用"
                    description="请确认账号授权与当前管理范围。"
                    variant="empty"
                  />
                ) : error ? (
                  <AdminDataTableState
                    columns={tableColumns}
                    title="教师列表加载失败"
                    description={error}
                    variant="error"
                    onRetry={() => void reload()}
                  />
                ) : !data ? (
                  <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载教师" />
                ) : !data.items.length && !data.pending.length ? (
                  <AdminDataTableState
                    columns={tableColumns}
                    title={search || status !== 'all' ? '没有符合条件的教师' : '还没有教师账号'}
                    description={
                      search || status !== 'all' ? '请调整搜索或状态筛选。' : '新建后可在班级页面分配任课老师。'
                    }
                    variant="empty"
                  />
                ) : (
                  <>
                    {data.pending.map((operation) => (
                      <TeacherRow
                        key={operation.id}
                        name={operation.username}
                        username={operation.username}
                        status={operation.requiresReview ? '待核验' : '处理中'}
                        columns={tableColumns}
                        actions={
                          <Button
                            id={`teacher-receipt-${operation.id}`}
                            size="sm"
                            variant="outline"
                            onClick={() => setAction({ kind: 'receipt', operationId: operation.id })}
                          >
                            查看进度
                          </Button>
                        }
                      />
                    ))}
                    {data.items.map((teacher) => {
                      const teacherName = teacher.displayName || teacher.username;
                      const passwordTriggerId = `teacher-password-${teacher.id}`;
                      const hasMoreMenu = Boolean(
                        (writable &&
                          (teacher.actions.edit ||
                            teacher.actions.reset ||
                            teacher.actions.enable ||
                            teacher.actions.disable)) ||
                          (teacher.operationId && !teacher.pending),
                      );
                      return (
                        <TeacherRow
                          key={teacher.id}
                          name={teacherName}
                          username={teacher.username}
                          classes={teacher.classes}
                          availableClasses={workspaceClasses}
                          canManageClasses={canManageClasses && !teacher.pending && teacher.status === 'active'}
                          canRemoveClass={(classId) =>
                            Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, classId))
                          }
                          canAddClass={(classId) =>
                            Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, classId))
                          }
                          canOpenClass={(classId) =>
                            Boolean(workspaceId && hasTeachingPermission(profile, 'teaching.class.read', workspaceId, classId))
                          }
                          onOpenClass={(item, triggerId) =>
                            setClassModal({ id: item.id, name: item.name, returnFocusId: triggerId })
                          }
                          onAddClass={(classId) => addTeacherClass(teacher, classId)}
                          onRemoveClass={(classId) => removeTeacherClass(teacher, classId)}
                          status={teacher.pending ? '处理中' : teacher.status === 'active' ? '已启用' : '已禁用'}
                          columns={tableColumns}
                          actions={
                            <div className="flex items-center gap-1.5 whitespace-nowrap">
                              {teacher.pending && teacher.operationId ? (
                                <Button
                                  id={`teacher-pending-${teacher.id}`}
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    setAction({
                                      kind: 'receipt',
                                      operationId: teacher.operationId!,
                                      triggerId: `teacher-pending-${teacher.id}`,
                                    })
                                  }
                                >
                                  查看进度
                                </Button>
                              ) : (
                                <Button
                                  id={passwordTriggerId}
                                  size="sm"
                                  variant="outline"
                                  onClick={() => setPasswordTarget({ teacher, returnFocusId: passwordTriggerId })}
                                >
                                  查看密码
                                </Button>
                              )}
                              {hasMoreMenu ? (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      id={`teacher-more-${teacher.id}`}
                                      size="icon-sm"
                                      variant="ghost"
                                      aria-label={`教师“${teacherName}”的更多操作`}
                                    >
                                      <MoreHorizontal aria-hidden="true" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    {writable && teacher.actions.edit ? (
                                      <DropdownMenuItem onSelect={() => setAction({ kind: 'edit', teacher })}>
                                        重命名
                                      </DropdownMenuItem>
                                    ) : null}
                                    {writable && teacher.actions.reset ? (
                                      <DropdownMenuItem onSelect={() => setAction({ kind: 'password', teacher })}>
                                        重置密码
                                      </DropdownMenuItem>
                                    ) : null}
                                    {writable && (teacher.actions.enable || teacher.actions.disable) ? (
                                      <DropdownMenuItem
                                        variant={teacher.actions.disable ? 'destructive' : 'default'}
                                        onSelect={() => setAction({ kind: 'status', teacher })}
                                      >
                                        {teacher.actions.disable ? '禁用账号' : '启用账号'}
                                      </DropdownMenuItem>
                                    ) : null}
                                    {teacher.operationId && !teacher.pending ? (
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          setAction({
                                            kind: 'receipt',
                                            operationId: teacher.operationId!,
                                            triggerId: `teacher-more-${teacher.id}`,
                                          })
                                        }
                                      >
                                        最近操作
                                      </DropdownMenuItem>
                                    ) : null}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              ) : null}
                            </div>
                          }
                        />
                      );
                    })}
                  </>
                )}
              </>
            )}
          </AdminDataTable>
        </AdminPaginatedList>

        {passwordTarget && session.token && workspaceId && allowed ? (
          <PasswordViewDialog
            open
            returnFocusId={passwordTarget.returnFocusId}
            recordProps={{
              kind: 'teacher-account',
              id: passwordTarget.teacher.id,
              token: session.token,
              workspaceId,
              onResetPassword:
                writable && passwordTarget.teacher.actions.reset
                  ? () => {
                      const target = passwordTarget.teacher;
                      setPasswordTarget(null);
                      setAction({ kind: 'password', teacher: target });
                    }
                  : undefined,
            }}
            onClose={() => setPasswordTarget(null)}
          />
        ) : null}

        {action && session.token && workspaceId && allowed ? (
          <TeacherAccountDialog
            key={
              action.kind === 'create'
                ? 'create'
                : action.kind === 'receipt'
                  ? `receipt:${action.operationId}`
                  : `${action.kind}:${action.teacher.id}`
            }
            action={action}
            token={session.token}
            workspaceId={workspaceId}
            writable={writable}
            onClose={() => setAction(null)}
            onUpdate={() => void reload()}
            onNotice={setNotice}
          />
        ) : null}

        {classModal && session.token && workspaceId ? (
          <TeachingClassDetailDialog
            key={classModal.id}
            classId={classModal.id}
            initialName={classModal.name}
            initialTab="edit"
            allowTabSwitch
            learnersHref={teachingClassHref(classModal.id, returnTo, 'learners')}
            returnFocusId={classModal.returnFocusId}
            token={session.token}
            profile={profile}
            workspaceId={workspaceId}
            isPlatformAdmin={context.isPlatformAdmin}
            writable={context.writableWorkspace}
            onClose={() => setClassModal(null)}
            onChanged={() => {
              void Promise.all([reload(), classCatalog.reload()]);
            }}
            onNotice={setNotice}
          />
        ) : null}
      </section>
    </div>
  );
}

function TeacherRow({
  name,
  username,
  classes,
  availableClasses,
  canManageClasses,
  canRemoveClass,
  canAddClass,
  canOpenClass,
  onOpenClass,
  onAddClass,
  onRemoveClass,
  status,
  actions,
  columns: tableColumns,
}: {
  name?: string;
  username?: string;
  classes?: TeachingTeacherAccount['classes'];
  availableClasses?: TeachingClass[];
  canManageClasses?: boolean;
  canRemoveClass?: (id: string) => boolean;
  canAddClass?: (id: string) => boolean;
  canOpenClass?: (id: string) => boolean;
  onOpenClass?: (item: { id: string; name: string }, triggerId?: string) => void;
  onAddClass?: (id: string) => Promise<void>;
  onRemoveClass?: (id: string) => Promise<void>;
  status: string;
  actions: React.ReactNode;
  columns: readonly AdminDataColumn[];
}) {
  const tone = status === '已启用' ? 'success' : status === '已禁用' ? 'neutral' : 'warning';
  const badge = <span className={`admin-pill admin-pill-${tone}`}>{status}</span>;
  return (
    <TableRow>
      {tableColumns.map((column) => (
        <AdminDataTableCell key={column.id} column={column}>
          {column.id === 'name' ? (
            <>
              <AdminDataTableText>{name || '—'}</AdminDataTableText>
              <div className="mt-0.5 grid min-w-0 max-w-full justify-items-start gap-1 @min-[45rem]:hidden">
                {username && username !== name ? (
                  <span className="block max-w-full truncate font-mono text-xs text-muted-foreground" title={username}>
                    {username}
                  </span>
                ) : null}
                {badge}
              </div>
            </>
          ) : null}
          {column.id === 'username' ? <AdminDataTableText className="font-mono">{username || '—'}</AdminDataTableText> : null}
          {column.id === 'classes' ? (
            classes !== undefined ? (
              <TeachingInlineClassPopover
                entityName={name || username || '教师'}
                kind="teacher"
                classes={classes}
                availableClasses={availableClasses ?? []}
                canManage={Boolean(canManageClasses && onAddClass && onRemoveClass)}
                canRemoveClass={canRemoveClass}
                canAddClass={canAddClass}
                canOpenClass={canOpenClass}
                onOpenClass={onOpenClass}
                emptyLabel="—"
                onAdd={(id) => (onAddClass ? onAddClass(id) : Promise.resolve())}
                onRemove={(id) => (onRemoveClass ? onRemoveClass(id) : Promise.resolve())}
              />
            ) : (
              '—'
            )
          ) : null}
          {column.id === 'status' ? badge : null}
          {column.id === 'actions' ? actions : null}
        </AdminDataTableCell>
      ))}
    </TableRow>
  );
}
