'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink } from './shared/admin-route-link';
import { useAdminEntryQuery } from './admin-page-cache';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { TableCell, TableRow } from '@/components/ui/table';
import { canAccessAdminPath, canUseRangePermission, moduleLinks, navigationForModule } from '@/lib/admin-modules';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { adminMinuteFormatter } from '@/lib/admin-screen';
import type { AdminProfile, CloudWorkspaceView } from '@/lib/admin-types';
import { canCreateTeachingClass, hasTeachingPermission } from '@/lib/teaching-api';
import { teachingClassHref } from '@/lib/platform-management-navigation';
import { fetchPersonalWorkbenchInstances, fetchWorkbenchHome, fetchWorkbenchImages, fetchWorkbenchInstances, fetchWorkbenchSchedule, fetchWorkbenchTemplates, WORKBENCH_INSTANCE_PAGE_SIZE, WORKBENCH_MATERIAL_PAGE_SIZE, type WorkbenchCapabilities, type WorkbenchImage, type WorkbenchInstance, type WorkbenchInstanceView, type WorkbenchMaterialPage, type WorkbenchSection, type WorkbenchTemplate } from '@/lib/workbench-api';
import { AdminPaginationControls, getPagination } from './admin-pagination';
import { useAdminSession } from './use-admin-session';
import { useAdminData } from './use-admin-data';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { usePlatformManagement } from './use-platform-management';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminNotice } from './shared/admin-notice';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminPageHeader } from './shared/admin-page-header';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import styles from './workbench-home-screen.module.css';
import { TeacherWorkbenchModules, TeacherWorkbenchSchedule, WorkbenchModuleCard, WorkbenchModuleGrid } from './teacher-workbench-schedule';
import { WorkbenchInstanceActions, WorkbenchMaterialActions, workbenchImageHref, workbenchTemplateHref } from './workbench-resource-actions';

const changedWorkspaceMessage = '当前管理范围已变更，请在基础配置核对后重试。';
const instanceColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例名称', priority: 'primary', width: '28%', minWidth: '9.5rem' },
  { id: 'kind', label: '类型', priority: 'secondary', width: '10%', minWidth: '5.5rem' },
  { id: 'createdAt', label: '创建时间', priority: 'tertiary', width: '20%', minWidth: '10rem', align: 'left' },
  { id: 'expiresAt', label: '使用截止', priority: 'secondary', width: '20%', minWidth: '10rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'secondary', width: '12%', minWidth: '6.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '10%', minWidth: '5.5rem' },
];
const materialColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '名称', priority: 'primary', width: '52%', minWidth: '10rem' },
  { id: 'createdAt', label: '创建时间', priority: 'secondary', width: '30%', minWidth: '10rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'primary', width: '18%', minWidth: '6rem' },
];
const managedInstanceColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '实例名称', priority: 'primary', width: '26%', minWidth: '9.5rem' },
  { id: 'kind', label: '类型', priority: 'secondary', width: '9%', minWidth: '5.5rem' },
  { id: 'createdBy', label: '创建人', priority: 'secondary', width: '12%', minWidth: '6.5rem' },
  { id: 'createdAt', label: '创建时间', priority: 'tertiary', width: '19%', minWidth: '10rem', align: 'left' },
  { id: 'expiresAt', label: '回收时间', priority: 'secondary', width: '19%', minWidth: '10rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '9.5rem' },
];
const managedMaterialColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '名称', priority: 'primary', width: '24%', minWidth: '8.5rem' },
  { id: 'description', label: '简介', priority: 'secondary', width: '26%', minWidth: '9rem' },
  { id: 'createdBy', label: '创建人', priority: 'secondary', width: '12%', minWidth: '6.5rem' },
  { id: 'createdAt', label: '创建时间', priority: 'secondary', width: '20%', minWidth: '10rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '9rem' },
];
const classColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '班级名称', priority: 'primary', width: '34%', minWidth: '9.5rem' },
  { id: 'learners', label: '学员数', priority: 'secondary', width: '11%', minWidth: '5rem', align: 'left' },
  { id: 'expiresAt', label: '到期时间', priority: 'secondary', width: '26%', minWidth: '10.5rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'secondary', width: '13%', minWidth: '6rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '16%', minWidth: '9.5rem' },
];

function dateTime(value: string | null) {
  if (!value) return '未记录';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未记录';
  return adminMinuteFormatter.format(date);
}

function instanceStatus(row: WorkbenchInstance) {
  if (row.status !== 'running' || !row.powerState) return row.status;
  if (row.powerPhase) return row.powerPhase === 'stopping' ? 'power_stopping' : 'power_starting';
  const states: Record<string, string> = { stopped_standard: 'power_stopped_standard', partial: 'power_partial', unknown: 'power_unknown' };
  return states[row.powerState] ?? row.powerState;
}

function resourceHref(row: WorkbenchInstance, returnTo: string, personal: boolean, allOwners = false) {
  const query = new URLSearchParams({ returnTo });
  if (personal) query.set('creator', 'me');
  if (row.instanceMode === 'range') return `/admin/ranges/${encodeURIComponent(row.id)}?${query}`;
  query.set('instanceId', row.id);
  if (!personal) query.set('owner', allOwners ? 'all' : 'mine');
  if (row.status === 'create_failed' || row.status === 'destroyed') query.set('view', 'history');
  return `/admin/instances?${query}`;
}

function SectionState<T>({ section, error, columns, empty, reload, canOpenSettings }: {
  section: WorkbenchSection<T> | null | undefined; error: string | null; columns: readonly AdminDataColumn[]; empty: string; reload: () => void;
  canOpenSettings?: boolean;
}) {
  const failure = error || section?.error?.message;
  if (failure) {
    const needsSetup = section?.error?.code === 'image_catalog_unconfigured' || failure === changedWorkspaceMessage;
    const action = needsSetup
      ? canOpenSettings && <Button asChild size="sm" variant="outline"><AdminRouteLink href="/admin/workbench/settings">基础配置</AdminRouteLink></Button>
      : <Button size="sm" variant="outline" onClick={reload}>重试</Button>;
    return <TableRow><TableCell colSpan={columns.length} className={styles.state}>
      <AdminNotice tone={needsSetup ? 'warning' : 'error'} actions={action}>{failure}</AdminNotice>
    </TableCell></TableRow>;
  }
  if (!section) return <TableLoadingState columnCount={columns.length} rowCount={2} label="正在加载工作台" />;
  return <AdminDataTableState columns={columns} variant="empty" title={empty} />;
}

function CreateShortcut({ href, children, secondary }: { href: string; children: ReactNode; secondary?: boolean }) {
  return <Button asChild size="sm" variant={secondary ? 'outline' : 'default'}>
    <AdminRouteLink href={href}><Plus aria-hidden="true" />{children}</AdminRouteLink>
  </Button>;
}

function HomeSection({ title, headerExtra, actions, children, fullWidth, className, dataSlot }: {
  title: string; headerExtra?: ReactNode; actions?: ReactNode; children: ReactNode; fullWidth?: boolean; className?: string; dataSlot?: string;
}) {
  return <section className={className ? `${styles.section} ${className}` : styles.section} aria-label={title} data-full-width={fullWidth || undefined} data-slot={dataSlot}>
    <div className={styles.heading}>
      <h2>{title}</h2>
      {headerExtra}
      {actions ? <div className={styles.headingActions}>{actions}</div> : null}
    </div>
    {children}
  </section>;
}

type ManagedMaterialAccess = { profile: AdminProfile; workspace: CloudWorkspaceView; apiBaseUrl: string; returnTo: string };

function WorkbenchManagedMaterialSection({
  kind,
  workspaceId,
  enabled,
  workspaceError,
  canOpenSettings,
  access,
  reloadRef,
  onUnfilteredTotalChange,
}: {
  kind: 'templates' | 'images';
  workspaceId: string;
  enabled: boolean;
  workspaceError: string | null;
  canOpenSettings: boolean;
  access: ManagedMaterialAccess;
  reloadRef: MutableRefObject<(() => Promise<void>) | null>;
  onUnfilteredTotalChange: (total: number | null) => void;
}) {
  const { isReady, token } = useAdminSession();
  const baseUrl = resolveAdminApiBaseUrl();
  const template = kind === 'templates';
  const title = template ? '拓扑管理' : '镜像管理';
  const label = template ? '拓扑' : '镜像';
  const path = template ? '/admin/scenarios' : '/admin/image-center';
  const searchPlaceholder = template ? '搜索拓扑名称或简介' : '搜索镜像名称或简介';
  const searchLabel = template ? '搜索拓扑' : '搜索镜像';
  const clearLabel = template ? '清空拓扑搜索' : '清空镜像搜索';
  const columns = useMemo(() => managedMaterialColumns.map(column => {
    if (column.id === 'name') return { ...column, label: `${label}名称` };
    if (column.id === 'description') return { ...column, label: `${label}简介` };
    return column;
  }), [label]);

  const [queryState, setQueryState] = useState({ page: 1, q: '' });
  const [draft, setDraft] = useState('');
  const [result, setResult] = useState<WorkbenchMaterialPage<WorkbenchTemplate | WorkbenchImage> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(true);
  const [lastTotal, setLastTotal] = useState<number | null>(null);

  const requestSeq = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const debounceTimer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mounted = useRef(true);
  const skipNextEffectKey = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(debounceTimer.current);
      controllerRef.current?.abort();
    };
  }, []);

  const runFetch = useCallback(async (targetPage: number, targetQuery: string) => {
    controllerRef.current?.abort();
    if (!enabled || !isReady || !token || !workspaceId) return;
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setIsPending(true);
    setError(null);
    try {
      const fetcher = template ? fetchWorkbenchTemplates : fetchWorkbenchImages;
      const next = await fetcher(baseUrl, token, {
        workspaceId,
        page: targetPage,
        pageSize: WORKBENCH_MATERIAL_PAGE_SIZE,
        q: targetQuery,
        signal: controller.signal,
      });
      if (!mounted.current || controller.signal.aborted || seq !== requestSeq.current) return;
      setResult(next);
      setIsPending(false);
      if (next.error) {
        setLastTotal(null);
        if (!targetQuery) onUnfilteredTotalChange(null);
      } else {
        const nextTotal = next.total ?? 0;
        setLastTotal(nextTotal);
        if (!targetQuery) onUnfilteredTotalChange(nextTotal);
        if (next.page !== targetPage) {
          skipNextEffectKey.current = `${next.page}:${targetQuery}`;
          setQueryState({ page: next.page, q: targetQuery });
        }
      }
    } catch (failure) {
      if (!mounted.current || controller.signal.aborted || seq !== requestSeq.current) return;
      setError(failure instanceof Error ? failure.message : '加载失败，请重试。');
      setIsPending(false);
      if (!targetQuery) onUnfilteredTotalChange(null);
    }
  }, [baseUrl, enabled, isReady, onUnfilteredTotalChange, template, token, workspaceId]);

  useEffect(() => {
    if (!enabled || !isReady || !token || !workspaceId) return;
    const key = `${queryState.page}:${queryState.q}`;
    if (skipNextEffectKey.current === key) {
      skipNextEffectKey.current = null;
      return;
    }
    void runFetch(queryState.page, queryState.q);
  }, [enabled, isReady, queryState.page, queryState.q, runFetch, token, workspaceId]);

  const reload = useCallback(() => runFetch(queryState.page, queryState.q), [queryState.page, queryState.q, runFetch]);
  useEffect(() => {
    reloadRef.current = reload;
    return () => {
      if (reloadRef.current === reload) reloadRef.current = null;
    };
  }, [reload, reloadRef]);

  function queueSearch(rawValue: string) {
    window.clearTimeout(debounceTimer.current);
    if (composing.current) return;
    const nextQ = rawValue.trim();
    if (nextQ === queryState.q) return;
    debounceTimer.current = window.setTimeout(() => {
      setQueryState(current => (current.q === nextQ ? current : { page: 1, q: nextQ }));
    }, 250);
  }

  function commitSearch(rawValue: string) {
    window.clearTimeout(debounceTimer.current);
    const nextQ = rawValue.trim();
    setQueryState(current => (current.q === nextQ ? current : { page: 1, q: nextQ }));
  }

  function clearSearch() {
    window.clearTimeout(debounceTimer.current);
    setDraft('');
    setQueryState(current => (current.q === '' && current.page === 1 ? current : { page: 1, q: '' }));
    inputRef.current?.focus();
  }

  const effectiveError = workspaceError || error;
  const hasSectionError = Boolean(effectiveError || result?.error);
  const effectiveTotal = hasSectionError ? null : (result?.total ?? lastTotal);
  const pagination = getPagination(effectiveTotal ?? 0, queryState.page, WORKBENCH_MATERIAL_PAGE_SIZE);
  const showFooter = !hasSectionError && effectiveTotal !== null;
  const emptyMessage = queryState.q
    ? (template ? '未找到匹配的拓扑。' : '未找到匹配的镜像。')
    : (template ? '暂无可用拓扑。' : '暂无可用镜像。');

  return <HomeSection
    title={title}
    className={styles.materialSection}
    dataSlot={template ? 'workbench-templates-card' : 'workbench-images-card'}
    headerExtra={<div className={styles.sectionSearch}>
      <Search aria-hidden="true" className={styles.sectionSearchIcon} />
      <Input
        ref={inputRef}
        type="search"
        aria-label={searchLabel}
        placeholder={searchPlaceholder}
        value={draft}
        className={styles.sectionSearchInput}
        onChange={event => {
          const value = event.currentTarget.value;
          setDraft(value);
          queueSearch(value);
        }}
        onCompositionStart={() => {
          composing.current = true;
          window.clearTimeout(debounceTimer.current);
        }}
        onCompositionEnd={event => {
          composing.current = false;
          const value = event.currentTarget.value;
          setDraft(value);
          queueSearch(value);
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !composing.current && !event.nativeEvent.isComposing) {
            event.preventDefault();
            commitSearch(draft);
          } else if (event.key === 'Escape' && draft) {
            event.preventDefault();
            clearSearch();
          }
        }}
      />
      {draft ? <button type="button" className={styles.sectionSearchClear} aria-label={clearLabel} title="清空" onClick={clearSearch}>
        <X aria-hidden="true" />
      </button> : null}
    </div>}
    actions={<Button asChild size="sm" variant="outline"><AdminRouteLink href={path}>{title}</AdminRouteLink></Button>}
  >
    <AdminPaginatedList
      className={styles.materialList}
      footer={showFooter ? <AdminPaginationControls
        compact
        label={template ? '拓扑分页' : '镜像分页'}
        pageSize={WORKBENCH_MATERIAL_PAGE_SIZE}
        pagination={pagination}
        isPending={isPending}
        isTotalKnown
        onPageSelect={nextPage => setQueryState(current => (current.page === nextPage ? current : { ...current, page: nextPage }))}
      /> : null}
    >
      <AdminDataTable label={title} columns={columns} isRefreshing={isPending && Boolean(result)}>
        {(_, visible) => !result?.items.length || effectiveError || result.error
          ? <SectionState section={result} columns={visible} error={effectiveError} reload={() => { void reload(); }}
              empty={emptyMessage} canOpenSettings={canOpenSettings} />
          : result.items.map(row => <TableRow key={row.id}>{visible.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <>
              <AdminDataTableText asChild><AdminRouteLink className="font-medium no-underline hover:underline focus-visible:underline" href={'status' in row
                ? workbenchTemplateHref(row, access.returnTo) : workbenchImageHref(row, access.returnTo)}>{row.name}</AdminRouteLink></AdminDataTableText>
              {!visible.some(item => item.id === 'createdAt') && <div className={styles.rowDetails}>
                <AdminDataTableText>{row.createdBy || '未记录'}</AdminDataTableText>
                {dateTime(row.createdAt)}
              </div>}
            </> : null}
            {column.id === 'description' ? <AdminDataTableText>{row.description?.trim() || '—'}</AdminDataTableText> : null}
            {column.id === 'createdBy' ? <AdminDataTableText>{row.createdBy || '未记录'}</AdminDataTableText> : null}
            {column.id === 'createdAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row.createdAt)}</span> : null}
            {column.id === 'actions' ? <WorkbenchMaterialActions row={row} access={access} onSaved={patch => setResult(current => {
              if (!current) return current;
              return { ...current, items: current.items.map(item => item.id === row.id ? { ...item, ...patch } : item) };
            })} /> : null}
          </AdminDataTableCell>)}</TableRow>)}
      </AdminDataTable>
    </AdminPaginatedList>
  </HomeSection>;
}

export function WorkbenchHomeScreen() {
  const session = useAdminSession();
  const workspace = useCloudWorkspace();
  const profile = workspace?.isReady ? workspace.profile : null;
  const source = useMemo(() => JSON.stringify([
    session.profile?.id, profile?.id, profile?.role, profile?.permissions, profile?.permissionGrants,
    profile?.modules, profile?.isPlatformManager, profile?.rbacMode, profile?.cloudWorkspaceId,
    workspace?.workspace?.id, workspace?.isReady, workspace?.isSwitching,
  ]), [session.profile?.id, profile, workspace?.workspace?.id, workspace?.isReady, workspace?.isSwitching]);
  return <WorkbenchHomeContent key={source} />;
}

function WorkbenchHomeContent() {
  const workspace = useCloudWorkspace();
  const management = usePlatformManagement();
  const profile = workspace?.isReady && workspace.profile?.id === management.session.profile?.id ? workspace.profile : null;
  const workspaceId = workspace?.workspace?.id;
  const signedIn = Boolean(management.session.isReady && management.session.token && profile);
  const ready = Boolean(signedIn && !workspace?.isSwitching && workspaceId);
  const searchParams = useAdminEntryQuery();
  const isPlatformManager = profile?.isPlatformManager === true;
  const instanceView: WorkbenchInstanceView = !isPlatformManager && searchParams.get('instanceView') === 'current' ? 'current' : 'running';
  const [instancePage, setInstancePage] = useState(() => {
    const value = Number(searchParams.get('instancePage'));
    return Number.isSafeInteger(value) && value > 0 ? value : 1;
  });
  const hasTaskPermission = (classId?: string) =>
    hasTeachingPermission(profile, 'module.teaching.access', workspaceId, classId) &&
    hasTeachingPermission(profile, 'teaching.task.read', workspaceId, classId);
  const showSchedule = canAccessAdminPath(profile, '/admin/teaching/tasks', { workspaceId }) &&
    (hasTaskPermission() || !!profile?.permissionGrants?.some(grant => grant.scopeType === 'class' && hasTaskPermission(grant.scopeId)));
  const loader = useCallback((base: string, token: string, signal: AbortSignal) =>
    fetchWorkbenchHome(base, token, {
      workspaceId,
      signal,
      includeInstances: false,
      ...(isPlatformManager ? { includeMaterials: false } : {}),
    }), [workspaceId, isPlatformManager]);
  const { data, error, reload } = useAdminData(loader, ready, 'workbench:overview');
  const loadSchedule = useCallback((base: string, token: string, signal: AbortSignal) =>
    fetchWorkbenchSchedule(base, token, workspaceId, signal), [workspaceId]);
  const schedule = useAdminData(loadSchedule, ready && showSchedule, 'workbench:schedule');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const templatesReloadRef = useRef<(() => Promise<void>) | null>(null);
  const imagesReloadRef = useRef<(() => Promise<void>) | null>(null);
  const [managedTemplateTotal, setManagedTemplateTotal] = useState<number | null>(null);
  const [managedImageTotal, setManagedImageTotal] = useState<number | null>(null);
  async function refresh() {
    if (!ready || isRefreshing) return;
    setIsRefreshing(true);
    try {
      await Promise.all([
        reload(),
        showSchedule && schedule.reload(),
        isPlatformManager ? managed.reload() : personalInstances.reload(),
        isPlatformManager ? templatesReloadRef.current?.() : undefined,
        isPlatformManager ? imagesReloadRef.current?.() : undefined,
      ]);
    }
    finally { setIsRefreshing(false); }
  }
  function homeHref(view: WorkbenchInstanceView, page = 1) {
    const params = new URLSearchParams();
    if (view === 'current') params.set('instanceView', view);
    if (isPlatformManager && page > 1) params.set('instancePage', String(page));
    const day = searchParams.get('date');
    if (showSchedule && day && /^\d{4}-\d{2}-\d{2}$/.test(day)) params.set('date', day);
    return `/admin/workbench${params.size ? `?${params}` : ''}`;
  }
  function changeView(value: WorkbenchInstanceView) {
    if (value !== instanceView) window.history.replaceState(null, '', homeHref(value));
  }
  const context = { workspaceId };
  const accessible = (path: string) => canAccessAdminPath(profile, path, context);
  const canReadInstances = ready && (accessible('/admin/instances') || accessible('/admin/ranges'));
  const loadPersonalInstances = useCallback(async (base: string, token: string, signal: AbortSignal) => ({
    ...await fetchPersonalWorkbenchInstances(base, token, workspaceId!, instanceView, signal),
    view: instanceView,
  }), [workspaceId, instanceView]);
  const personalInstances = useAdminData(loadPersonalInstances, canReadInstances && !isPlatformManager, `workbench:personal-instances:${instanceView}`);
  const personalInstanceSection = personalInstances.data?.view === instanceView ? personalInstances.data : null;
  const loadManaged = useCallback(async (base: string, token: string, signal: AbortSignal) => ({
    ...await fetchWorkbenchInstances(base, token, workspaceId!, instancePage, signal),
    requestedPage: instancePage,
  }), [workspaceId, instancePage]);
  const managed = useAdminData(loadManaged, canReadInstances && isPlatformManager, instancePage === 1 ? 'workbench:managed-instances:1' : undefined);
  const activePage = managed.data?.requestedPage === instancePage ? managed.data : null;
  const [lastTotal, setLastTotal] = useState<number | null>(null);
  useEffect(() => { if (activePage) setLastTotal(activePage.total); }, [activePage]);
  const workspaceError = error === changedWorkspaceMessage || managed.error === changedWorkspaceMessage ? changedWorkspaceMessage : null;
  const instanceError = workspaceError || managed.error;
  const resourceError = workspaceError || error;
  const total = instanceError ? null : activePage?.total ?? lastTotal;
  const pagination = getPagination(total ?? 0, activePage?.page ?? instancePage, WORKBENCH_INSTANCE_PAGE_SIZE);
  const returnTo = homeHref(instanceView, activePage?.page ?? instancePage);
  function selectInstancePage(page: number) {
    setInstancePage(page);
    window.history.replaceState(null, '', homeHref(instanceView, page));
  }
  const capabilities: WorkbenchCapabilities = data?.capabilities ?? {
    personalInstances: accessible('/admin/instances') || accessible('/admin/ranges'),
    personalTemplates: accessible('/admin/scenarios'), personalImages: accessible('/admin/image-center'),
    teachingClasses: accessible('/admin/teaching/classes'), managementExceptions: false, materialsFirst: false,
  };
  const hasPersonalSections = capabilities.personalInstances || capabilities.personalTemplates || capabilities.personalImages;
  const classEntry = capabilities.teachingClasses && accessible('/admin/teaching/classes');
  const showClasses = isPlatformManager && capabilities.teachingClasses && Boolean(data?.classes?.items.length || data?.classes?.error);
  const accountEntry = accessible('/admin/workbench/accounts');
  const rangeEntry = useMemo(() => {
    if (!hasPersonalSections) return undefined;
    return isPlatformManager
      ? moduleLinks(profile, { workspaceId }, 'range')[0]
      : navigationForModule('range', profile, { workspaceId })[0];
  }, [hasPersonalSections, isPlatformManager, profile, workspaceId]);
  const rolesEntry = accessible('/admin/workbench/roles');
  const showManagement = accountEntry || rolesEntry;
  const scheduleOnly = showSchedule && !hasPersonalSections && !showManagement;
  const currentWorkspace = workspace?.workspace;
  const canWrite = Boolean(ready && currentWorkspace && currentWorkspace.id !== 'legacy-unbound' && !currentWorkspace.isReadOnly);
  const createClass = !isPlatformManager && classEntry && canWrite && canCreateTeachingClass(profile, currentWorkspace);
  const createTask = !isPlatformManager && showSchedule && canWrite && accessible('/admin/teaching/tasks/new');
  const createAccount = signedIn && accountEntry && management.writable && !workspace?.isSwitching;
  const createTopology = !isPlatformManager && !classEntry && !showSchedule && canWrite &&
    currentWorkspace?.capabilities?.provisioning === true && accessible('/admin/scenarios/new');
  let title = '工作台';
  if (isPlatformManager) title = '平台工作台';
  else if (showSchedule || classEntry) title = '教学工作台';
  else if (rangeEntry) title = capabilities.materialsFirst ? '靶场制作工作台' : '靶场工作台';
  const summary = resourceError ? undefined : data;
  const rangeMetrics = [];
  if (capabilities.personalInstances) rangeMetrics.push({
    label: isPlatformManager ? '运行实例' : instanceView === 'current' ? '本人当前实例' : '本人运行实例',
    value: isPlatformManager ? total : personalInstances.error || personalInstanceSection?.error ? null : personalInstanceSection?.total,
  });
  if (capabilities.personalTemplates) rangeMetrics.push({
    label: isPlatformManager ? '拓扑' : '本人拓扑',
    value: isPlatformManager ? (workspaceError ? null : managedTemplateTotal) : (summary?.templates?.error ? null : summary?.templates?.total),
  });
  if (capabilities.personalImages) rangeMetrics.push({
    label: isPlatformManager ? '镜像' : '本人镜像',
    value: isPlatformManager ? (workspaceError ? null : managedImageTotal) : (summary?.images?.error ? null : summary?.images?.total),
  });
  const retry = () => { void refresh(); };
  const retryInstances = () => { void managed.reload(); };
  const access = profile && currentWorkspace ? { profile, workspace: currentWorkspace, apiBaseUrl: resolveAdminApiBaseUrl(), returnTo } : null;
  const managedInstances = access && capabilities.personalInstances && rangeEntry ? <HomeSection title="实例管理" fullWidth
    actions={<Button asChild size="sm" variant="outline"><AdminRouteLink href={rangeEntry.href}>靶场管理</AdminRouteLink></Button>}>
    <AdminPaginatedList footer={pagination.totalPages > 1 && <AdminPaginationControls navigationOnly label="实例分页" pageSize={WORKBENCH_INSTANCE_PAGE_SIZE}
      pagination={pagination} isPending={!activePage && !instanceError} isTotalKnown={total !== null} onPageSelect={selectInstancePage} />}>
      <AdminDataTable label="实例管理" columns={managedInstanceColumns} isRefreshing={!activePage && !instanceError}>{(_, columns) =>
        !activePage?.items.length || instanceError ? <SectionState section={activePage} columns={columns} error={instanceError}
          empty="暂无运行中的实例。" reload={retryInstances} canOpenSettings={accessible('/admin/workbench/settings')} /> : activePage.items.map(row => {
          const href = resourceHref(row, returnTo, false, true);
          return <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <>
              <AdminDataTableText asChild><AdminRouteLink className="font-medium hover:underline" href={href}>{row.name}</AdminRouteLink></AdminDataTableText>
              {!columns.some(item => item.id === 'kind') && <div className={styles.rowDetails}>
                <AdminDataTableText>{row.instanceMode === 'range' ? '编排实例' : '实例'} · {row.createdBy}</AdminDataTableText>
                回收 {dateTime(row.expiresAt)}
              </div>}
            </> : null}
            {column.id === 'kind' ? row.instanceMode === 'range' ? '编排实例' : '实例' : null}
            {column.id === 'createdBy' ? <AdminDataTableText>{row.createdBy}</AdminDataTableText> : null}
            {column.id === 'createdAt' || column.id === 'expiresAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row[column.id])}</span> : null}
            {column.id === 'actions' ? <WorkbenchInstanceActions row={row} href={href} access={access} onChanged={retryInstances} /> : null}
          </AdminDataTableCell>)}</TableRow>;
        })}
      </AdminDataTable>
    </AdminPaginatedList>
  </HomeSection> : null;

  function renderInstances(section: WorkbenchSection<WorkbenchInstance> | null | undefined, personal: boolean) {
    const failure = personal ? personalInstances.error : resourceError;
    const reloadSection = personal ? () => { void personalInstances.reload(); } : retry;
    return <AdminDataTable label={personal ? '我创建的实例' : '管理范围内需处理'} columns={instanceColumns} isRefreshing={isRefreshing}>{(_, columns) => !section?.items.length || failure || section.error
      ? <SectionState section={section} columns={columns} error={failure} reload={reloadSection}
        empty={personal ? (instanceView === 'running' ? '暂无运行中的实例。' : '暂无当前实例。') : '暂无需要处理的实例。'}
        canOpenSettings={accessible('/admin/workbench/settings')} />
      : section.items.map(row => <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column} className={column.id === 'status' ? '[&_[data-slot=badge]]:h-auto [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:whitespace-normal' : undefined}>
        {column.id === 'name' ? <>
          <AdminDataTableText asChild><AdminRouteLink className="font-medium hover:underline" href={resourceHref(row, returnTo, personal, isPlatformManager)}>{row.name}</AdminRouteLink></AdminDataTableText>
          {!columns.some(item => item.id === 'kind') && <div className={styles.rowDetails}>
            <div>{row.instanceMode === 'range' ? '编排实例' : '单实例'} <StatusBadge status={instanceStatus(row)} /></div>
            截止 {dateTime(row.expiresAt)}
          </div>}
        </> : null}
        {column.id === 'kind' ? row.instanceMode === 'range' ? '编排实例' : '单实例' : null}
        {column.id === 'createdAt' || column.id === 'expiresAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row[column.id])}</span> : null}
        {column.id === 'status' ? <StatusBadge status={instanceStatus(row)} /> : null}
        {column.id === 'actions' ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={resourceHref(row, returnTo, personal, isPlatformManager)} aria-label={`管理${row.name}`}>管理</AdminRouteLink></Button> : null}
      </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>;
  }
  const instances = isPlatformManager ? managedInstances : capabilities.personalInstances ? <HomeSection title="我创建的实例" actions={<>
    <div className="inline-flex gap-1" role="group" aria-label="实例状态筛选">{(['running', 'current'] as const).map(value => <Button key={value} size="sm" variant={instanceView === value ? 'secondary' : 'ghost'} aria-pressed={instanceView === value} onClick={() => changeView(value)}>{value === 'running' ? '运行中' : '全部当前'}</Button>)}</div>
    {accessible('/admin/instances') ? <Button asChild variant="outline" size="sm"><AdminRouteLink href={`/admin/instances?creator=me&returnTo=${encodeURIComponent(returnTo)}`}>进入实例管理</AdminRouteLink></Button> : null}
    {accessible('/admin/ranges') ? <Button asChild variant="outline" size="sm"><AdminRouteLink href={`/admin/ranges?creator=me&returnTo=${encodeURIComponent(returnTo)}`}>进入编排实例</AdminRouteLink></Button> : null}
  </>}>{renderInstances(personalInstanceSection, true)}
    {instanceView === 'current' ? <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>创建失败记录也可在历史中查看。</span>
      {accessible('/admin/instances') ? <AdminRouteLink className="text-primary underline-offset-4 hover:underline" href={`/admin/instances?creator=me&view=history&returnTo=${encodeURIComponent(returnTo)}`}>单实例历史</AdminRouteLink> : null}
      {accessible('/admin/ranges') ? <AdminRouteLink className="text-primary underline-offset-4 hover:underline" href={`/admin/ranges?creator=me&view=history&returnTo=${encodeURIComponent(returnTo)}`}>编排实例历史</AdminRouteLink> : null}
    </p> : null}
  </HomeSection> : null;
  const materials = isPlatformManager ? <>
    {access && workspaceId && capabilities.personalTemplates ? <WorkbenchManagedMaterialSection
      kind="templates"
      workspaceId={workspaceId}
      enabled={ready && capabilities.personalTemplates}
      workspaceError={workspaceError}
      canOpenSettings={accessible('/admin/workbench/settings')}
      access={access}
      reloadRef={templatesReloadRef}
      onUnfilteredTotalChange={setManagedTemplateTotal}
    /> : null}
    {access && workspaceId && capabilities.personalImages ? <WorkbenchManagedMaterialSection
      kind="images"
      workspaceId={workspaceId}
      enabled={ready && capabilities.personalImages}
      workspaceError={workspaceError}
      canOpenSettings={accessible('/admin/workbench/settings')}
      access={access}
      reloadRef={imagesReloadRef}
      onUnfilteredTotalChange={setManagedImageTotal}
    /> : null}
  </> : capabilities.personalTemplates || capabilities.personalImages ? <div className={styles.materials}>
    {capabilities.personalTemplates ? <HomeSection title="最近创建的场景拓扑" actions={<Button asChild size="sm" variant="ghost"><AdminRouteLink href={`/admin/scenarios?view=mine&creator=me&returnTo=${encodeURIComponent(returnTo)}`}>全部拓扑</AdminRouteLink></Button>}>
      <AdminDataTable label="最近创建的场景拓扑" columns={materialColumns} isRefreshing={isRefreshing}>{(_, columns) => !data?.templates?.items.length || error || data.templates.error
        ? <SectionState section={data?.templates} columns={columns} error={error} reload={retry} empty="暂无拓扑创建记录。" />
        : data.templates.items.map(row => <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
          {column.id === 'name' ? <AdminDataTableText asChild><AdminRouteLink className="font-medium hover:underline" href={`/admin/scenarios/${encodeURIComponent(row.id)}?returnTo=${encodeURIComponent(returnTo)}`}>{row.name}</AdminRouteLink></AdminDataTableText> : null}
          {column.id === 'name' && !columns.some(item => item.id === 'createdAt') && <div className={styles.rowDetails}>{dateTime(row.createdAt)}</div>}
          {column.id === 'createdAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row.createdAt)}</span> : null}
          {column.id === 'status' ? <StatusBadge status={row.status} /> : null}
        </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>
    </HomeSection> : null}
    {capabilities.personalImages ? <HomeSection title="最近创建的镜像" actions={<Button asChild size="sm" variant="ghost"><AdminRouteLink href={`/admin/image-center?view=mine&creator=me&returnTo=${encodeURIComponent(returnTo)}`}>全部镜像</AdminRouteLink></Button>}>
      <AdminDataTable label="最近创建的镜像" columns={materialColumns} isRefreshing={isRefreshing}>{(_, columns) => !data?.images?.items.length || error || data.images.error
        ? <SectionState section={data?.images} columns={columns} error={error} reload={retry} empty="暂无镜像创建记录。" canOpenSettings={accessible('/admin/workbench/settings')} />
        : data.images.items.map(row => <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
          {column.id === 'name' ? <AdminDataTableText asChild><AdminRouteLink className="font-medium hover:underline" href={`/admin/image-center?view=mine&creator=me&assetId=${encodeURIComponent(row.id)}&returnTo=${encodeURIComponent(returnTo)}`}>{row.name}</AdminRouteLink></AdminDataTableText> : null}
          {column.id === 'name' && !columns.some(item => item.id === 'createdAt') && <div className={styles.rowDetails}>{dateTime(row.createdAt)}</div>}
          {column.id === 'createdAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row.createdAt)}</span> : null}
          {column.id === 'status' ? <StatusBadge status={!row.enabled ? 'disabled' : row.visibility === 'platform' ? 'published' : 'private'} /> : null}
        </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>
    </HomeSection> : null}
  </div> : null;
  const classes = showClasses ? <HomeSection title="我的班级" actions={<Button asChild size="sm" variant="outline"><AdminRouteLink href="/admin/teaching/classes">全部班级</AdminRouteLink></Button>}>
        <AdminDataTable label="我的班级" columns={classColumns} isRefreshing={isRefreshing}>{(_, columns) => !data?.classes?.items.length || resourceError || data.classes.error
          ? <SectionState section={data?.classes} columns={columns} error={resourceError} reload={retry} empty="还没有绑定的班级。" />
          : data.classes.items.map(row => <TableRow key={row.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <AdminDataTableText asChild><AdminRouteLink className="font-medium hover:underline" href={teachingClassHref(row.id, returnTo)}>{row.name}</AdminRouteLink></AdminDataTableText> : null}
            {column.id === 'name' && !columns.some(item => item.id === 'expiresAt') && <div className={styles.rowDetails}>
              <div>{row.learnerCount} 名学员 · {row.status === 'active' ? '有效' : row.status === 'expired' ? '已到期' : '待确认'}</div>
              到期 {dateTime(row.expiresAt)}
            </div>}
            {column.id === 'learners' ? <span className="font-mono tabular-nums">{row.learnerCount}</span> : null}
            {column.id === 'status' ? <span className={`admin-pill admin-pill-${row.status === 'active' ? 'success' : 'warning'}`}>{row.status === 'active' ? '有效' : row.status === 'expired' ? '已到期' : '待确认'}</span> : null}
            {column.id === 'expiresAt' ? <span className="font-mono text-xs tabular-nums">{dateTime(row.expiresAt)}</span> : null}
            {column.id === 'actions' ? <div className="flex gap-2"><Button asChild size="sm" variant="outline"><AdminRouteLink href={teachingClassHref(row.id, returnTo, 'learners')}>成员</AdminRouteLink></Button>{hasTeachingPermission(profile, 'teaching.class.manage', workspaceId, row.id) ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={teachingClassHref(row.id, returnTo, 'teachers')}>编辑</AdminRouteLink></Button> : null}</div> : null}
          </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>
      </HomeSection> : null;
  return <div className="admin-screen"><section className={`admin-workbench-surface ${styles.home}`}>
    <AdminPageHeader title={title}
      overview={ready && rangeEntry ? { label: '靶场资源概览', metrics: rangeMetrics, minimumDigits: 1 } : undefined} action={<>
      {!scheduleOnly && <Button size="icon-sm" variant="ghost" title="刷新工作台" aria-label={isRefreshing ? '刷新中' : '刷新'} disabled={!ready || isRefreshing || !data && !error} onClick={() => void refresh()}><RefreshCw aria-hidden="true" /></Button>}
      {createClass && <CreateShortcut secondary={createTask} href={`/admin/teaching/classes?${new URLSearchParams({ action: 'create', returnTo })}`}>创建班级</CreateShortcut>}
      {createTask && <CreateShortcut href={`/admin/teaching/tasks/new?${new URLSearchParams({ returnTo })}`}>创建任务</CreateShortcut>}
      {createAccount && <CreateShortcut href="/admin/workbench/accounts?action=create">新建用户</CreateShortcut>}
      {createTopology && <CreateShortcut href="/admin/scenarios?view=mine&action=create">新建拓扑</CreateShortcut>}
    </>} />
    {!ready ? <AdminNotice actions={isPlatformManager && accessible('/admin/workbench/settings') && (!workspaceId || workspace?.error)
      ? <Button asChild size="sm" variant="outline"><AdminRouteLink href="/admin/workbench/settings">基础配置</AdminRouteLink></Button> : null}>
      {workspace?.error ? '账号配置加载失败，请重试或联系管理员。' : workspace?.isReady && !workspace?.isSwitching
        ? isPlatformManager ? '请在工作台的「基础配置」完成账号配置。' : '账号尚未配置，请联系管理员。' : <ContentActivity label="正在加载账号配置" />}
    </AdminNotice> : <>
      {(rangeEntry || classEntry || showSchedule || showManagement) && <WorkbenchModuleGrid>
        {rangeEntry && <WorkbenchModuleCard variant="range" title="靶场管理" href={rangeEntry.href} actionLabel="进入靶场管理"
          description={[capabilities.personalImages && '镜像', capabilities.personalTemplates && '场景拓扑', capabilities.personalInstances && '实例'].filter(Boolean).join('、')} />}
        {isPlatformManager && classEntry ? <WorkbenchModuleCard variant="teaching" title="教学管理" href="/admin/teaching/classes"
          actionLabel="进入班级管理" description="班级名册与任课安排"
          metrics={showSchedule ? [{ label: '今日任务', value: !schedule.error ? schedule.data?.today.total ?? '—' : '—' }] : undefined} />
          : <TeacherWorkbenchModules inline classEntry={classEntry} taskEntry={showSchedule} classes={!error && !data?.classes?.error ? data?.classes?.total : null} schedule={schedule.data ?? undefined} />}
        {showManagement && <WorkbenchModuleCard variant="accounts" title={accountEntry ? '平台用户' : '角色权限'} description={rolesEntry ? '角色与功能授权' : '登录账号与账号状态'}
          href={accountEntry ? '/admin/workbench/accounts' : '/admin/workbench/roles'} actionLabel={accountEntry ? '进入用户管理' : '进入角色管理'} />}
      </WorkbenchModuleGrid>}
      {showSchedule && <TeacherWorkbenchSchedule schedule={schedule.data ?? undefined} error={workspaceError || (schedule.error && '暂时无法读取教学日程。')} reload={schedule.reload} showRefresh={scheduleOnly} refreshing={isRefreshing} />}
      {isPlatformManager
        ? hasPersonalSections && <div className={styles.managedResources}>{instances}{materials}</div>
        : capabilities.materialsFirst ? <>{materials}{instances}</> : <>{instances}{materials}</>}
      {isPlatformManager ? classes : null}
      {capabilities.managementExceptions && (data?.exceptions?.items.length || data?.exceptions?.error) ? <HomeSection title="管理范围内需处理">{renderInstances(data.exceptions, false)}</HomeSection> : null}
      {!data && !error && !hasPersonalSections && !showClasses && !showSchedule ? <ContentActivity label="正在加载工作台" /> : null}
      {data && !showManagement && !hasPersonalSections && !classEntry && !showClasses && !showSchedule && !data.exceptions?.items.length && !data.exceptions?.error ? <p className="text-sm text-muted-foreground">当前没有可处理的工作台对象。</p> : null}
      {error && !hasPersonalSections && !showClasses && !showSchedule ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={retry}>重试</Button>}>{error}</AdminNotice> : null}
    </>}
  </section></div>;
}
