'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import type { TeachingBulkAction } from './teaching-instance-bulk';
import type { ClassHostRights } from './class-host-access';
import type { InstanceNode } from './managed-range-nodes';
import type { TeachingTopologyView } from './teaching-runtime-topology';
import { AdminRouteLink } from './shared/admin-route-link';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { TableRow } from '@/components/ui/table';
import { AdminPaginationControls, ADMIN_PAGE_SIZE_OPTIONS, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { TeachingInstanceReboot, type RebootReceipt } from './teaching-instance-reboot';
import styles from './teaching-instances-screen.module.css';
import lists from './teaching-lists.module.css';
import { TeachingInstancePower, type TeachingPowerAction } from './teaching-instance-power';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { taskKindLabel, type TaskKind } from './theory/assessment-model';
import { dateLabel, reason, useTheoryRead, useTheoryRequest, type PageData } from './theory/workspace';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';
import { PlatformMappedEntryCell, isPlatformPortMappingMode } from './shared/platform-port-mappings';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';

const ClassHostDialog = dynamic(() => import('./class-host-access').then(module => module.ClassHostDialog));
const InstanceExpiryDialog = dynamic(() => import('./instance-expiry-dialog').then(module => module.InstanceExpiryDialog));
const InstancePowerDialog = dynamic(() => import('./instance-power-dialog').then(module => module.InstancePowerDialog));
const TeachingInstanceBulk = dynamic(() => import('./teaching-instance-bulk').then(module => module.TeachingInstanceBulk));
const EnvironmentRecovery = dynamic(() => import('./teaching-environment-recovery').then(module => module.TeachingEnvironmentRecovery));
const ManagedRangeNodes = dynamic(() => import('./managed-range-nodes').then(module => module.ManagedRangeNodes));
const TeachingRuntimeTopology = dynamic(() => import('./teaching-runtime-topology').then(module => module.TeachingRuntimeTopology), {
  loading: () => <ContentActivity label="正在读取运行拓扑" />,
});

type Mode = 'single' | 'range';
export type TeachingInstanceRow = {
  id: string; name: string; status: string; classId: string; className: string; username: string;
  questionName: string; taskId: string; taskName: string; taskKind?: TaskKind; round: number; deadline: string; version: string;
  powerState: string | null; powerAction?: TeachingPowerAction | null; ip: string | null; nodeCount: number | null;
  accessMode?: OpenStackTargetAccessMode; targetAccessMode?: OpenStackTargetAccessMode; platformPortMappings?: PlatformAccessEntry[];
  canReboot?: boolean; rebootOperation?: RebootReceipt | null;
  job: { type: string; status: string; updatedAt: string } | null;
};
type Instance = TeachingInstanceRow;
const jobTypes: Record<string, string> = {
  create: '创建', update: '更新', destroy: '回收', retry: '重试', refresh_status: '核对状态',
  reset: '重置', economical_stop: '节省停机', resume: '恢复开机', change_expiry: '调整期限',
};
const activityColumns: readonly AdminDataColumn[] = [
  { id: 'kind', label: '作业', priority: 'primary', width: '24%', minWidth: '6rem', align: 'left' },
  { id: 'created', label: '发起时间', priority: 'secondary', width: '30%', minWidth: '10rem', align: 'left' },
  { id: 'finished', label: '完成时间', priority: 'secondary', width: '30%', minWidth: '10rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'primary', width: '16%', minWidth: '6rem', align: 'left' },
];
type InstanceActivityData = {
  nodes: InstanceNode[];
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  jobs: PageData<{ id: string; jobType: string; status: string; createdAt: string; finishedAt: string | null }>;
};


function InstanceActivity({ mode, endpoint, request, isPlatformAdmin, canControlNodes, resetDeadline, canReadTopology, canEditTopology, scope, hostRights, deadline, name }: {
  mode: Mode; endpoint: string; request: ReturnType<typeof useTheoryRequest>['request']; isPlatformAdmin: boolean;
  hostRights?: ClassHostRights; deadline: string; name: string; canControlNodes: boolean; resetDeadline?: string; canReadTopology: boolean; canEditTopology: boolean; scope: string;
}) {
  const [page, setPage] = useState(1);
  const [connect, setConnect] = useState(false);
  const [tab, setTab] = useState(mode === 'range' ? 'nodes' : 'jobs');
  const activity = useTheoryRead<InstanceActivityData>(request, tab === 'topology' ? null : `${endpoint}/activity?page=${tab === 'jobs' ? page : 1}`);
  const topology = useTheoryRead<TeachingTopologyView>(request, canReadTopology && tab === 'topology' ? `${endpoint}/topology` : null);
  const jobs = activity.data?.jobs;
  const readError = activity.error && <div className="flex flex-wrap items-center gap-2">
    <AdminNotice tone="error">{teachingErrorMessage(activity.error, isPlatformAdmin)}</AdminNotice>
    <Button variant="outline" size="sm" onClick={activity.retry}>重新读取</Button>
  </div>;
  const table = <AdminDataTable columns={activityColumns} label="作业记录">{(columns, visibleColumns) =>
    !jobs ? <TableLoadingState columnCount={columns.length} rowCount={2} label="正在读取作业记录" />
      : !jobs.items.length ? <AdminDataTableState columns={columns} title="暂无作业记录" variant="empty" />
        : jobs.items.map(job => <TableRow key={job.id}>{columns.map(column => <AdminDataTableCell key={column.id} column={column}>
          {column.id === 'kind' ? <>
            <span>{jobTypes[job.jobType] ?? '实例作业'}</span>
            {!visibleColumns.some(item => item.id === 'created') ? (
              <div className="text-xs text-muted-foreground whitespace-normal">
                发起 {dateLabel(job.createdAt)}{job.finishedAt && <div>完成 {dateLabel(job.finishedAt)}</div>}
              </div>
            ) : null}
          </> : column.id === 'created' ? <time className="font-mono" dateTime={job.createdAt}>{dateLabel(job.createdAt)}</time>
          : column.id === 'finished' ? (job.finishedAt ? <time className="font-mono" dateTime={job.finishedAt}>{dateLabel(job.finishedAt)}</time> : '—')
          : <StatusBadge status={job.status} />}
        </AdminDataTableCell>)}</TableRow>)
  }</AdminDataTable>;
  const jobsPanel = readError || <>
    <div className={`admin-table-scroll min-h-[11rem] flex-1 ${lists.list}`}>{table}</div>
    {jobs && jobs.total > jobs.pageSize && <AdminPaginationControls label="作业分页" pageSize={jobs.pageSize}
      pagination={getPagination(jobs.total, jobs.page, jobs.pageSize)} navigationOnly onPageSelect={setPage} />}
  </>;
  if (mode === 'single') return <section className="flex min-h-[13rem] flex-1 flex-col overflow-hidden rounded-[var(--radius)] border border-border bg-card" aria-label="实例作业记录">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3.5 py-2">
      <h3 className="text-xs font-semibold text-foreground">作业记录</h3>
      {hostRights ? <div>
        <Button id="teaching-single-connect" variant="outline" size="xs" onClick={() => setConnect(true)}>连接靶机</Button>
        {connect && <ClassHostDialog {...hostRights} endpoint={endpoint} name={name} request={request} deadline={deadline}
          returnFocusId="teaching-single-connect" onClose={() => setConnect(false)} />}
      </div> : null}
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">{jobsPanel}</div>
  </section>;
  return <Tabs value={tab} onValueChange={setTab} className="flex min-h-[16rem] min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--radius)] border border-border bg-card">
    <div className="border-b border-border bg-muted/30 px-3 pt-1">
      <TabsList variant="line" aria-label="编排实例详情"><TabsTrigger value="nodes">节点目录</TabsTrigger>
        {canReadTopology && <TabsTrigger value="topology">运行拓扑</TabsTrigger>}
        <TabsTrigger value="jobs">作业记录</TabsTrigger></TabsList>
    </div>
    <TabsContent value="nodes" className="mt-0 flex min-h-0 flex-1 flex-col overflow-auto p-3">{readError || <ManagedRangeNodes nodes={activity.data?.nodes}
      targetAccessMode={activity.data?.targetAccessMode} platformPortMappings={activity.data?.platformPortMappings}
      endpoint={endpoint} request={request} isPlatformAdmin={isPlatformAdmin} scope={scope} canControl={canControlNodes} resetDeadline={resetDeadline} hostRights={hostRights} deadline={deadline} />}</TabsContent>
    <TabsContent value="jobs" className="mt-0 flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">{jobsPanel}</TabsContent>
    {canReadTopology && <TabsContent value="topology" className="mt-0 flex min-h-0 flex-1 flex-col overflow-auto p-3">{tab === 'topology' && (topology.error
      ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={topology.retry}>重新读取</Button>}>
          {teachingErrorMessage(topology.error, isPlatformAdmin)}</AdminNotice>
      : <TeachingRuntimeTopology data={topology.data} manage={canEditTopology ? { endpoint, request, refresh: topology.retry } : undefined} />)}</TabsContent>}
  </Tabs>;
}

function instanceColumns(mode: Mode): readonly AdminDataColumn[] {
  if (mode === 'single') {
    return [
      { id: 'name', label: '实例名称', priority: 'primary', width: '14%', minWidth: '8rem' },
      { id: 'className', label: '班级', priority: 'tertiary', width: '14%', minWidth: '7.5rem' },
      { id: 'username', label: '学员', priority: 'secondary', width: '11%', minWidth: '7rem' },
      { id: 'taskName', label: '班级任务', priority: 'tertiary', width: '12%', minWidth: '7rem' },
      { id: 'questionName', label: '题目', priority: 'detail', width: '12%', minWidth: '7rem' },
      { id: 'connection', label: 'IP 地址', priority: 'secondary', width: '10%', minWidth: '7.5rem', align: 'left' },
      { id: 'deadline', label: '使用截止', priority: 'secondary', width: '12%', minWidth: '8.5rem', align: 'left' },
      { id: 'status', label: '状态', priority: 'primary', width: '8%', minWidth: '5.5rem' },
      { id: 'actions', label: '操作', priority: 'primary', width: '7%', minWidth: '5.5rem' },
    ];
  }
  return [
    { id: 'name', label: '编排名称', priority: 'primary', width: '16%', minWidth: '8rem' },
    { id: 'className', label: '班级', priority: 'tertiary', width: '14%', minWidth: '7.5rem' },
    { id: 'username', label: '学员', priority: 'secondary', width: '12%', minWidth: '7rem' },
    { id: 'taskName', label: '班级任务', priority: 'tertiary', width: '12%', minWidth: '7rem' },
    { id: 'questionName', label: '题目', priority: 'detail', width: '13%', minWidth: '7rem' },
    { id: 'connection', label: '节点数', priority: 'secondary', width: '6%', minWidth: '4.5rem', align: 'left' },
    { id: 'deadline', label: '使用截止', priority: 'secondary', width: '12%', minWidth: '8.5rem', align: 'left' },
    { id: 'status', label: '状态', priority: 'primary', width: '8%', minWidth: '5.5rem' },
    { id: 'actions', label: '操作', priority: 'primary', width: '7%', minWidth: '5.5rem' },
  ];
}
const views = [{ value: 'current', label: '当前实例' }, { value: 'history', label: '历史实例' }];
const instanceScopeFilters = ['classId', 'taskId', 'learnerId'] as const;
const currentStatuses = [
  { value: 'opening', label: '开通中' },
  { value: 'running', label: '运行中' },
  { value: 'stopped', label: '已停机' },
  { value: 'power_transition', label: '启停中' },
  { value: 'power_review', label: '电源待核验' },
  { value: 'releasing', label: '回收中' },
  { value: 'failed', label: '操作失败' },
];
const rangeStatuses = currentStatuses.filter(item => ['opening', 'running', 'releasing', 'failed'].includes(item.value));

function taskLabel(row: Instance) {
  return row.taskKind ? `${taskKindLabel(row.taskKind)} · ${row.taskName}` : row.taskName;
}

function InstanceStatus({ row }: { row: Instance }) {
  const power = row.powerState === 'stopped_standard' ? 'power_stopped_standard' : row.powerState;
  return <StatusBadge status={row.status === 'running' && power ? power : row.status} />;
}

export function TeachingInstancesScreen({ mode }: { mode: Mode }) {
  const context = useTeachingWorkspaceScope();
  return <InstanceList key={`${context.source}:${mode}`} mode={mode} context={context} />;
}

function InstanceList({ mode, context }: { mode: Mode; context: ReturnType<typeof useTeachingWorkspaceScope> }) {
  const api = useTheoryRequest();
  const params = useSearchParams();
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.find(size => size === Number(params.get('pageSize'))) ?? preferredSize;
  const page = Math.min(1_000_000, Math.max(1, Math.trunc(Number(params.get('page'))) || 1));
  const view = params.get('view') === 'history' ? 'history' : 'current';
  const columns = instanceColumns(mode);
  const search = (params.get('search') ?? '').slice(0, 120);
  const statusOptions = mode === 'single' ? currentStatuses : rangeStatuses;
  const status = view === 'current' ? statusOptions.find(item => item.value === params.get('status'))?.value ?? '' : '';
  const title = mode === 'single' ? '实例管理' : '编排实例';
  const path = `/admin/teaching/${mode === 'single' ? 'instances' : 'ranges'}`;
  const endpoint = `/admin/teaching/instances/${mode}`;
  const source = parseAdminReturnTo(params.get('returnTo'));
  const taskPath = `/admin/teaching/tasks/${encodeURIComponent(params.get('taskId') ?? '')}`;
  const back = source?.pathname === taskPath && !source.hash && api.canOpen(taskPath) ? source.pathname + source.search : null;
  const query = new URLSearchParams({ view, page: String(page), pageSize: String(pageSize) });
  if (search) query.set('search', search);
  if (status) query.set('status', status);
  for (const key of instanceScopeFilters) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  const classId = query.get('classId') ?? '';
  const taskScope = query.has('learnerId') ? '指定学员' : query.has('taskId') ? '指定任务' : '';
  const filtered = Boolean(search || status || classId || taskScope);
  const readable = context.canLoad && Boolean(context.session.token) && api.canOpen(path);
  const [verifyingRelease, setVerifyingRelease] = useState(false);
  const list = useTheoryRead<PageData<Instance>>(api.request, readable ? `${endpoint}?${query}` : null, !verifyingRelease);
  useEffect(() => {
    if (verifyingRelease && (list.data || list.error)) setVerifyingRelease(false);
  }, [verifyingRelease, list.data, list.error]);
  const canFilterClass = readable && !taskScope && api.canOpen('/admin/teaching/classes');
  const [rebuildTarget, setRebuildTarget] = useState<string | null>(null);
  const [classFilterOpened, setClassFilterOpened] = useState(false);
  const classCatalog = useTeachingClassCatalog(context.workspace?.id, context.scope, canFilterClass && (classFilterOpened || Boolean(classId)), false);
  const classes = classCatalog.data?.filter(row => api.allowed('teaching.instance.read', row.id)) ?? [];
  const selectedClass = classes.find(row => row.id === classId);
  const taskId = query.get('taskId') ?? '';
  const [bulkTask, setBulkTask] = useState<string | null>(null);
  const bulkActions: TeachingBulkAction[] = [];
  if (taskId && classId && readable && context.writableWorkspace && view === 'current') {
    if (api.allowed('teaching.instance.release', classId)) bulkActions.push('release');
    if (mode === 'single' && api.allowed('teaching.instance.power', classId)) bulkActions.push('economical_stop', 'resume');
    if (mode === 'single' && api.allowed('teaching.instance.reboot', classId)) bulkActions.push('reboot');
    const supportsTimingByProvider = context.workspace?.provider !== 'tencent_cloud' && (context.workspace?.provider === 'alibaba_cloud' || context.workspace?.provider === 'openstack');
    const supportsTimingSchedule = supportsTimingByProvider && context.workspace?.capabilities?.powerControl !== false;
    const supportsExpiryUpdate = supportsTimingByProvider && context.workspace?.capabilities?.expiryUpdate !== false;
    if (mode === 'single' && (supportsTimingSchedule || supportsExpiryUpdate)) {
      if (supportsTimingSchedule && api.allowed('teaching.instance.schedule', classId)) bulkActions.push('schedule_stop', 'schedule_resume', 'cancel_schedule');
      if (supportsExpiryUpdate && api.allowed('teaching.instance.expiry', classId)) bulkActions.push('expiry');
    }
    if (mode === 'range' && api.allowed('teaching.instance.node_power', classId)) bulkActions.push('start', 'stop', 'node_reboot');
  }
  const [searchReset, setSearchReset] = useState(0);
  const [selection, setSelection] = useState<{ id: string; triggerId: string; version?: string } | null>(null);
  const [timing, setTiming] = useState<'expiry' | 'schedule' | null>(null);
  const [activityRefresh, setActivityRefresh] = useState(0);
  const selected = list.data?.items.find(row => row.id === selection?.id);
  const [message, setMessage] = useState('');
  const [exporting, setExporting] = useState<'list' | 'credentials' | null>(null);
  const [exportError, setExportError] = useState<{ kind: 'list' | 'credentials'; message: string } | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const exportQuery = new URLSearchParams(query);
  exportQuery.delete('page');
  exportQuery.delete('pageSize');
  const exportPath = `${endpoint}/task-export?${exportQuery}`;
  const canExportCredentials = Boolean(taskId && classId && readable && view === 'current' && context.writableWorkspace
    && api.allowed('teaching.instance.read', classId) && api.allowed('teaching.instance.export_credentials', classId));
  useEffect(() => {
    setExportError(null);
    setExporting(null);
    return () => { exportRequest.current?.abort(); exportRequest.current = null; };
  }, [exportPath, canExportCredentials]);
  async function downloadTaskList(kind: 'list' | 'credentials') {
    if (exportRequest.current || kind === 'credentials' && !canExportCredentials) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(kind);
    setExportError(null);
    try {
      if (kind === 'credentials') {
        await api.downloadAttachment(`${endpoint}/task-credentials.xlsx?${exportQuery}`, '任务靶机凭据.xlsx', controller.signal, 'POST');
      } else {
        await api.downloadAttachment(exportPath, `${mode === 'single' ? '任务实例' : '任务编排实例'}清单.csv`, controller.signal);
      }
      if (!controller.signal.aborted) setMessage(kind === 'credentials' ? '已导出靶机凭据。' : '已导出任务实例清单。');
    } catch (failure) {
      if (!controller.signal.aborted) setExportError({ kind, message: teachingErrorMessage(reason(failure), context.isPlatformAdmin) });
    } finally {
      if (exportRequest.current === controller) { exportRequest.current = null; setExporting(null); }
    }
  }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function change(values: Record<string, string>) {
    const next = new URLSearchParams(query);
    if (back) next.set('returnTo', back);
    next.delete('page');
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value); else next.delete(key);
    }
    setSelection(null);
    setError('');
    window.history.replaceState(null, '', `${path}?${next}`);
  }
  function clearFilters() {
    change(taskScope ? { search: '', status: '' } : { search: '', status: '', classId: '' });
    setSearchReset(value => value + 1);
  }
  function canRelease(row: Instance) {
    return view === 'current' && context.writableWorkspace && ['running', 'destroy_failed'].includes(row.status)
      && !['pending', 'running'].includes(row.job?.status ?? '') && api.allowed('teaching.instance.read', row.classId)
      && api.allowed('teaching.instance.release', row.classId);
  }
  function open(row: Instance, confirm = false, triggerId?: string) {
    setError('');
    setSelection(previous => ({ id: row.id, version: confirm ? row.version : undefined,
      triggerId: triggerId ?? (previous?.id === row.id ? previous.triggerId : `teaching-${confirm ? 'release' : 'resource'}-${row.id}`) }));
  }
  function check() {
    setError('');
    if (selection) setSelection({ ...selection, version: undefined });
    list.retry();
    setActivityRefresh(version => version + 1);
  }
  async function release(row: Instance) {
    if (request.current || !canRelease(row) || row.version !== selection?.version || error) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const result = await api.request<{ status: string }>(`${endpoint}/${encodeURIComponent(row.id)}/release`, 'POST', { expectedVersion: row.version }, controller.signal);
      if (!controller.signal.aborted) {
        setMessage(result.status === 'destroyed' ? '实例已回收。' : '回收请求已受理，可在实例详情核对作业进度。');
        setVerifyingRelease(true);
        check();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(teachingErrorMessage(reason(failure), context.isPlatformAdmin));
        setSelection(previous => previous && { ...previous, version: undefined });
        setVerifyingRelease(true);
        list.retry();
      }
    } finally {
      if (!controller.signal.aborted) { request.current = null; setBusy(false); }
    }
  }
  const close = () => { setTiming(null); setSelection(null); setError(''); };
  const hostRights = selected && view === 'current' && selected.status === 'running' && context.writableWorkspace && Date.parse(selected.deadline) > Date.now()
    ? { credentials: api.allowed('teaching.instance.read_credentials', selected.classId), vnc: api.allowed('teaching.instance.open_vnc', selected.classId) } : null;
  const supportsTimingByProvider = context.workspace?.provider !== 'tencent_cloud' && (context.workspace?.provider === 'alibaba_cloud' || context.workspace?.provider === 'openstack');
  const supportsTeachingTiming = supportsTimingByProvider && (
    context.workspace?.capabilities?.expiryUpdate !== false || context.workspace?.capabilities?.powerControl !== false
  );
  const teachingTiming = mode === 'single' && Boolean(selected && selected.status === 'running' && context.writableWorkspace
    && supportsTeachingTiming && Date.parse(selected.deadline) > Date.now());
  return <div className="admin-screen admin-pagination-screen"><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title={title} action={<>{bulkActions.length > 0 && <Button id="teaching-bulk-open" variant="outline" onClick={() => setBulkTask(taskId)}>批量操作</Button>}
      {taskId && classId && readable && api.allowed('teaching.instance.read', classId) && <Button variant="outline" disabled={Boolean(exporting)} onClick={() => void downloadTaskList('list')}>
        {exporting === 'list' && <ContentActivity label="正在导出任务清单" />}导出清单</Button>}
      {canExportCredentials && <Button variant="outline" disabled={Boolean(exporting)} onClick={() => void downloadTaskList('credentials')}>
        {exporting === 'credentials' && <ContentActivity label="正在导出靶机凭据" />}导出靶机凭据</Button>}
      {back && <Button asChild variant="outline"><AdminRouteLink href={back}>返回任务</AdminRouteLink></Button>}</>} />
    <AdminActionNotice message={message || null} onDismiss={() => setMessage('')} />
    {exportError && <AdminNotice tone="error" actions={<Button variant="outline" size="sm" onClick={() => void downloadTaskList(exportError.kind)}>重新导出</Button>}>{exportError.message}</AdminNotice>}
    <AdminListToolbar filtersAtStart views={views} activeView={view} onViewChange={value => change({ view: value, status: '' })}
      debounceSearch searchResetKey={searchReset} searchLabel="搜索班级实例" searchPlaceholder="搜索实例、班级、任务等" searchValue={search}
      onSearchChange={value => change({ search: value.slice(0, 120) })}
      searchControls={<>
        {canFilterClass && <Select value={classId || 'all'} onValueChange={value => change({ classId: value === 'all' ? '' : value })}
          onOpenChange={open => {
            if (!open) return;
            setClassFilterOpened(true);
            if (classCatalog.error) void classCatalog.reload();
          }}>
          <SelectTrigger aria-label="按班级筛选" className="w-36 max-w-full" title={selectedClass?.name}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start" className="max-w-72">
            <SelectItem value="all">全部班级</SelectItem>
            {classId && !selectedClass && <SelectItem value={classId}>指定班级</SelectItem>}
            {classes.map(row => <SelectItem key={row.id} value={row.id} className="whitespace-normal wrap-anywhere">{row.name}</SelectItem>)}
            {!classCatalog.data && <SelectItem disabled value="class-catalog-status">
              {classCatalog.error ? '加载失败，重新打开可重试' : <ContentActivity label="正在加载班级" />}
            </SelectItem>}
          </SelectContent>
        </Select>}
        {readable && view === 'current' && <Select value={status || 'all'} onValueChange={value => change({ status: value === 'all' ? '' : value })}>
          <SelectTrigger aria-label="按状态筛选" className="w-28 max-w-full"><SelectValue /></SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value="all">全部状态</SelectItem>
            {statusOptions.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
          </SelectContent>
        </Select>}
        {taskScope && <span className="px-1 text-xs font-medium text-muted-foreground">{taskScope}</span>}
        {(search || status || classId && !taskScope) && <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>清除筛选</Button>}
      </>}>
      <AdminPaginatedList className={`${styles.list} ${lists.list}`} footer={list.data?.total !== 0 && <AdminPaginationControls label="实例分页" pageSize={pageSize}
        pagination={getPagination(list.data?.total ?? 0, page, pageSize)} isTotalKnown={Boolean(list.data)}
        isPending={readable && !list.error && !list.data} onPageSelect={value => change({ page: String(value) })}
        onPageSizeChange={value => { setPageSize(value); change({ pageSize: String(value) }); }} />}>
        <AdminDataTable label={title} columns={columns}>{shown =>
          !readable ? <AdminDataTableState columns={shown} title="班级实例不可用" description="请核对当前账号的教学权限。" variant="empty" />
          : list.error ? <AdminDataTableState columns={shown} title="实例加载失败" description={teachingErrorMessage(list.error, context.isPlatformAdmin)} variant="error" onRetry={list.retry} />
          : !list.data ? <TableLoadingState columnCount={shown.length} rowCount={2} label="正在加载班级实例" />
          : !list.data.items.length ? <AdminDataTableState columns={shown} title={filtered ? '没有匹配的实例' : view === 'current' ? '暂无当前实例' : '暂无历史实例'} variant="empty" />
          : list.data.items.map(row => <TableRow key={row.id}>{shown.map(column => <AdminDataTableCell key={column.id} column={column}>
            {column.id === 'name' ? <><AdminDataTableText asChild><button type="button" className="max-w-full rounded-sm text-left font-semibold underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              id={`teaching-resource-${row.id}`} onClick={() => open(row)}>{row.name}</button></AdminDataTableText>
              <div className="text-xs text-muted-foreground @min-[45rem]:hidden">
                <span className="block truncate">学员 {row.username}</span>
                <time className="whitespace-normal" dateTime={row.deadline}>截止 {dateLabel(row.deadline)}</time>
              </div></>
            : column.id === 'status' ? <InstanceStatus row={row} />
            : column.id === 'connection' ? (mode === 'single' && isPlatformPortMappingMode(row)
              ? <PlatformMappedEntryCell entries={row.platformPortMappings} emptyText="—" />
              : <AdminDataTableText className={styles.connection}>{(mode === 'single' ? row.ip : row.nodeCount) ?? '—'}</AdminDataTableText>)
            : column.id === 'deadline' ? <AdminDataTableText asChild className="font-mono text-xs"><time dateTime={row.deadline}>{dateLabel(row.deadline)}</time></AdminDataTableText>
            : column.id === 'actions' ? <div className="flex items-center gap-1.5">
              <Button id={`teaching-detail-${row.id}`} type="button" size="xs" variant="link" className="font-semibold text-[var(--brand-primary)]"
                onClick={event => open(row, false, event.currentTarget.id)}>详情</Button>
              {canRelease(row) && <Button id={`teaching-release-${row.id}`} type="button" size="xs" variant="link" className="text-destructive"
                onClick={() => open(row, true)}>回收</Button>}
            </div>
            : column.id === 'taskName' ? <AdminDataTableText>{row.taskName}</AdminDataTableText>
            : <AdminDataTableText>{row[column.id as 'className' | 'username' | 'questionName']}</AdminDataTableText>}
          </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>
      </AdminPaginatedList>
    </AdminListToolbar>
    {bulkTask === taskId && bulkActions.length > 0 && <TeachingInstanceBulk key={`${classId}:${taskId}`} mode={mode} taskId={taskId} classId={classId}
      request={api.request} token={context.session.token!} actions={bulkActions} onClose={() => setBulkTask(null)} onChanged={list.retry} />}
    {selection && readable && <TeachingConfigSheet
      title={selected?.name ?? '实例详情'}
      description={selected ? `${mode === 'single' ? '单机实例' : '编排实例'} · ${selected.className}` : undefined}
      headerActions={selected ? <InstanceStatus row={selected} /> : undefined}
      className={selected && selection.version === undefined ? styles.detailDialog : undefined}
      returnFocusId={selection.triggerId}
      pending={busy}
      onClose={close}
      footer={<>
        {selected?.taskId && !taskId && <Button asChild variant="outline"><AdminRouteLink href={`${path}?${new URLSearchParams({ classId: selected.classId, taskId: selected.taskId })}`} onClick={close}>查看同任务实例</AdminRouteLink></Button>}
        <Button variant="outline" onClick={check} disabled={busy || verifyingRelease}>核对实例状态</Button>
        {selected && canRelease(selected) && !error && (selection.version === selected.version
          ? <Button variant="destructive" disabled={busy} onClick={() => void release(selected)}>确认回收</Button>
          : <Button variant="outline" onClick={() => open(selected, true)}>回收实例</Button>)}
        <Button type="button" variant="outline" disabled={busy} onClick={close}>关闭</Button>
      </>}>
      <div className={selected && selection.version === undefined ? 'flex min-h-0 flex-1 flex-col gap-3.5' : 'grid gap-4'}>
        {error && <AdminNotice tone="error">{error}</AdminNotice>}
        {list.error ? <AdminNotice tone="error">{teachingErrorMessage(list.error, context.isPlatformAdmin)}</AdminNotice>
        : !list.data ? <p role="status">正在核对实例状态…</p>
        : !selected ? <AdminNotice tone="info">此实例已不在当前列表，请返回核对当前或历史实例。</AdminNotice>
        : (() => {
          const extraMetric: [string, React.ReactNode] | null = mode === 'single' && isPlatformPortMappingMode(selected)
            ? ['平台映射入口', <PlatformMappedEntryCell key="pm" entries={selected.platformPortMappings} showAll emptyText="暂无" />]
            : mode === 'single' && selected.ip
              ? ['IP 地址', <span key="ip" className="font-mono text-xs tabular-nums">{selected.ip}</span>]
              : mode === 'range' && selected.nodeCount !== null
                ? ['节点数', <span key="nodes" className="font-mono text-xs tabular-nums">{selected.nodeCount}</span>]
                : null;
          const canRebuild = selection.version === undefined && context.writableWorkspace && api.allowed('teaching.instance.rebuild', selected.classId);
          const canSchedule = teachingTiming && api.allowed('teaching.instance.schedule', selected.classId);
          const canExpiry = teachingTiming && api.allowed('teaching.instance.expiry', selected.classId);
          return <>
            <div className="shrink-0 overflow-hidden rounded-[var(--radius)] border border-border bg-card">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3.5 py-2">
                <span className="text-xs font-medium text-muted-foreground">实例信息</span>
                {(canRebuild || canSchedule || canExpiry) ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canRebuild && <>
                      <Button id="teaching-rebuild" variant="outline" size="xs" onClick={() => setRebuildTarget(selected.id)}>{selected.status === 'running' ? '按原题重建' : '查看重建记录'}</Button>
                      {rebuildTarget === selected.id && <EnvironmentRecovery context={{ kind: 'rebuild', version: selected.version, canStart: selected.status === 'running' && Date.parse(selected.deadline) > Date.now() }}
                        name={selected.name} deadline={selected.deadline} endpoint={`${endpoint}/${encodeURIComponent(selected.id)}`} returnFocusId="teaching-rebuild" request={api.request} onClose={() => setRebuildTarget(null)} />}
                    </>}
                    {canSchedule && <Button id="teaching-timing-schedule" size="xs" variant="outline" onClick={() => setTiming('schedule')}>启停预约</Button>}
                    {canExpiry && <Button id="teaching-timing-expiry" size="xs" variant="outline" onClick={() => setTiming('expiry')}>修改回收时间</Button>}
                  </div>
                ) : null}
              </div>
              <dl className="grid grid-cols-1 gap-x-5 gap-y-2.5 px-3.5 py-3 text-sm sm:grid-cols-3 [&_dd]:min-w-0 [&_dd]:wrap-anywhere [&_dt]:text-xs [&_dt]:text-muted-foreground">
                <div className="grid gap-0.5">
                  <dt>班级</dt>
                  <dd className="font-medium text-foreground">{selected.className}</dd>
                </div>
                <div className="grid gap-0.5">
                  <dt>学员</dt>
                  <dd className="font-mono text-xs text-foreground">{selected.username}</dd>
                </div>
                <div className="grid gap-0.5">
                  <dt>{extraMetric ? '作答轮次' : '使用截止'}</dt>
                  <dd className={extraMetric ? 'text-foreground' : 'font-mono text-xs tabular-nums text-foreground'}>
                    {extraMetric ? `第 ${selected.round} 轮` : dateLabel(selected.deadline)}
                  </dd>
                </div>
                <div className="grid gap-0.5 sm:col-span-2">
                  <dt>班级任务</dt>
                  <dd className="text-foreground">{taskLabel(selected)}</dd>
                </div>
                <div className="grid gap-0.5">
                  <dt>{extraMetric ? '使用截止' : '作答轮次'}</dt>
                  <dd className={extraMetric ? 'font-mono text-xs tabular-nums text-foreground' : 'text-foreground'}>
                    {extraMetric ? dateLabel(selected.deadline) : `第 ${selected.round} 轮`}
                  </dd>
                </div>
                <div className={extraMetric ? 'grid gap-0.5 sm:col-span-2' : 'grid gap-0.5 sm:col-span-3'}>
                  <dt>题目</dt>
                  <dd className="text-foreground">{selected.questionName}</dd>
                </div>
                {extraMetric ? (
                  <div className="grid gap-0.5">
                    <dt>{extraMetric[0]}</dt>
                    <dd className="text-foreground">{extraMetric[1]}</dd>
                  </div>
                ) : null}
                {selection.version !== undefined && <div className="grid gap-1 border-t border-border/60 pt-2.5 sm:col-span-3">
                  <dt>最近作业</dt>
                  <dd>{selected.job ? <div className="flex flex-wrap items-center gap-2"><span>{jobTypes[selected.job.type] ?? '实例作业'}</span><StatusBadge status={selected.job.status} /><time className="font-mono text-xs tabular-nums" dateTime={selected.job.updatedAt}>{dateLabel(selected.job.updatedAt)}</time></div> : '暂无作业记录'}</dd>
                </div>}
              </dl>
            </div>
            {mode === 'single' && view === 'current' && <TeachingInstanceReboot key={selected.id} request={api.request} instanceId={selected.id}
              version={selected.version} canReboot={selected.canReboot === true} operation={selected.rebootOperation}
              scope={JSON.stringify([context.profile?.id, context.workspace?.id])} />}
            {mode === 'single' && view === 'current' && api.allowed('teaching.instance.power', selected.classId)
              && <TeachingInstancePower key={`power:${selected.id}`} request={api.request} instanceId={selected.id}
                version={selected.version} action={context.writableWorkspace ? selected.powerAction : null}
                scope={JSON.stringify([context.profile?.id, context.workspace?.id])} onRefresh={list.retry} />}
            {selection.version === undefined && <InstanceActivity key={`${selected.id}:${selected.version}:${activityRefresh}`} mode={mode}
              endpoint={`${endpoint}/${encodeURIComponent(selected.id)}`} request={api.request} isPlatformAdmin={context.isPlatformAdmin}
              scope={JSON.stringify([context.profile?.id, context.workspace?.id])}
              hostRights={hostRights?.credentials || hostRights?.vnc ? hostRights : undefined} name={selected.name} deadline={selected.deadline}
              resetDeadline={mode === 'range' && view === 'current' && selected.status === 'running' && context.writableWorkspace &&
                Date.parse(selected.deadline) > Date.now() && api.allowed('teaching.instance.node_reset', selected.classId) ? selected.deadline : undefined}
              canEditTopology={mode === 'range' && view === 'current' && selected.status === 'running' && Date.parse(selected.deadline) > Date.now()
                && context.writableWorkspace && api.allowed('teaching.instance.topology_write', selected.classId)}
              canReadTopology={mode === 'range' && api.allowed('teaching.instance.topology_read', selected.classId)}
              canControlNodes={mode === 'range' && view === 'current' && selected.status === 'running' && Date.parse(selected.deadline) > Date.now()
                && context.writableWorkspace && api.allowed('teaching.instance.node_power', selected.classId)} />}
            {selection.version === selected.version && canRelease(selected) && <AdminNotice tone="warning">确认回收后，{selected.username} 将失去此实例和其中未保存的数据。</AdminNotice>}
          </>;
        })()}
      </div>
    </TeachingConfigSheet>}
    {teachingTiming && selected && timing && context.session.token && api.allowed(`teaching.instance.${timing}`, selected.classId) && (timing === 'expiry'
      ? <InstanceExpiryDialog apiBaseUrl={resolveAdminApiBaseUrl()} token={context.session.token} scopeKey={context.source} target={{ kind: 'single', id: selected.id, classTiming: true }}
          name={selected.name} returnFocusId="teaching-timing-expiry" onClose={() => setTiming(null)} onChanged={list.retry} />
      : <InstancePowerDialog apiBaseUrl={resolveAdminApiBaseUrl()} token={context.session.token} scopeKey={context.source} target={{ kind: 'single', id: selected.id, classTiming: true }}
          name={selected.name} initialMode="manage" scheduleOnly scheduleResume={selected.powerAction === 'resume'} returnFocusId="teaching-timing-schedule" onClose={() => setTiming(null)} onChanged={list.retry} />)}
  </section></div>;
}
