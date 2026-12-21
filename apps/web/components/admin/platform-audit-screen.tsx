'use client';

import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';
import { useCallback, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { DateTimePicker, parseLocalDate } from '@/components/ui/date-time-picker';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { fetchPlatformAudit, scopeLabels, type PlatformAudit } from '@/lib/platform-accounts-api';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';
import { auditActionLabel, auditActionLabels, formatAccountTime } from './platform-audit-display';
import styles from './platform-audit-screen.module.css';

const columns: readonly AdminDataColumn[] = [
  { id: 'time', label: '时间', priority: 'secondary', width: '17%', minWidth: '10.5rem', align: 'left' },
  { id: 'actor', label: '操作者', priority: 'tertiary', width: '14%', minWidth: '7.5rem' },
  { id: 'event', label: '动作', priority: 'primary', width: '18%', minWidth: '8.5rem' },
  { id: 'target', label: '操作对象', priority: 'secondary', width: '33%', minWidth: '12rem' },
  { id: 'result', label: '结果', priority: 'secondary', width: '9%', minWidth: '5.5rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '9%', minWidth: '5.5rem' },
];
const resultLabels: Record<string, string> = { failed: '失败', pending: '待处理', pending_verification: '待核验', superseded: '已替代', completed: '已完成', success: '成功' };
const auditObjectLabels: Record<string, string> = {
  platform_account: '平台账号', teaching_learner: '学员账号', role: '角色', role_assignment: '角色授权',
  platform_authorization: '平台授权', teaching_class: '班级', theory_question: '题目', theory_paper: '试卷',
  theory_assessment: '班级任务', teaching_instance: '教学实例', teaching_import: '名单导入',
  teaching_learner_password_reset_batch: '批量密码重置',
  mcp_runtime_config: 'MCP 服务配置',
};
function auditObjectLabel(row: PlatformAudit) {
  const kind = row.targetKind ?? row.targetType;
  return kind && Object.hasOwn(auditObjectLabels, kind) ? auditObjectLabels[kind] : '操作对象';
}
function compactAuditId(id: string) {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id;
}
// Render only the documented non-sensitive audit fields; unknown payload keys stay out of the UI.
export function auditDifference(details?: Record<string, unknown> | null): { label: string; value: string }[] {
  if (!details) return [];
  const labels: Record<string, string> = { name: '名称', title: '标题', expiresAt: '到期时间', jobId: '作业编号', username: '用户名', loginUsername: '用户名', displayName: '姓名', status: '状态',
    roleKey: '角色', roles: '角色', permissionOverrides: '细粒度权限覆盖', userId: '被授权账号编号', scopeType: '范围类型', scopeId: '范围', affectedUsers: '影响人数', operationId: '操作编号', reason: '原因', permissions: '功能目录已调整',
    disabledToolsCount: '已禁用工具数', hasCustomPrompt: '自定义引导语', toolName: '工具名称', presetAction: '快捷策略' };
  const rows: { label: string; value: string }[] = [];
  for (const [key, value] of Object.entries(details)) {
    if ((key === 'before' || key === 'after') && value && typeof value === 'object' && !Array.isArray(value)) {
      auditDifference(value as Record<string, unknown>).forEach(row => rows.push({ label: `${key === 'before' ? '修改前' : '修改后'} · ${row.label}`, value: row.value }));
    } else if (key === 'scopeType' && (value === 'workspace' || value === 'class' || value === 'platform')) {
      rows.push({ label: labels[key], value: scopeLabels[value] });
    } else if (key in labels && (key !== 'scopeId' || details.scopeType === 'class')) {
      if (key === 'permissions' && Array.isArray(value)) rows.push({ label: labels[key], value: `${value.length} 项` });
      else if (key === 'roles' && Array.isArray(value)) {
        const names = value.map(item => (item && typeof item === 'object' && 'roleKey' in item ? String((item as { roleKey: unknown }).roleKey) : '')).filter(Boolean);
        rows.push({ label: labels[key], value: names.length ? names.join('、') : '无' });
      } else if (key === 'permissionOverrides' && Array.isArray(value)) {
        const grants = value.filter(item => item && typeof item === 'object' && (item as { effect?: unknown }).effect === 'grant').length;
        const denies = value.filter(item => item && typeof item === 'object' && (item as { effect?: unknown }).effect === 'deny').length;
        const summary = [grants ? `额外授予 ${grants} 项` : '', denies ? `移除 ${denies} 项` : ''].filter(Boolean).join('，');
        rows.push({ label: labels[key], value: summary || '无覆盖' });
      }
      else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) rows.push({ label: labels[key], value: value === null ? '—' : String(value) });
    }
  }
  return rows;
}

export function PlatformAuditScreen() {
  const context = usePlatformManagement();
  return <PlatformAuditContent key={context.source} context={context} />;
}

const emptyTimeRange = { from: '', to: '' };
type AuditTimeRange = typeof emptyTimeRange;

function auditTimeRangeLabel({ from, to }: AuditTimeRange) {
  if (from && to) return `${from.replace('T', ' ')} 至 ${to.replace('T', ' ')}`;
  if (from) return `自 ${from.replace('T', ' ')} 起`;
  if (to) return `截至 ${to.replace('T', ' ')}`;
  return '';
}

function PlatformAuditContent({ context }: { context: ReturnType<typeof usePlatformManagement> }) {
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState('all');
  const [action, setAction] = useState('');
  const [timeRange, setTimeRange] = useState(emptyTimeRange);
  const [draftRange, setDraftRange] = useState<AuditTimeRange | null>(null);
  const [page, setPage] = useState(1);
  const { pageSize, setPageSize } = useAdminPageSize();
  const [detail, setDetail] = useState<PlatformAudit | null>(null);
  const detailTrigger = useRef<string | undefined>(undefined);
  const { from, to } = timeRange;
  const loader = useCallback((base: string, token: string, signal: AbortSignal) => fetchPlatformAudit(base, token, {
    search: searchMode === 'all' ? query : undefined,
    target: searchMode === 'target' ? query : undefined,
    action, from: parseLocalDate(from)?.toISOString(), to: parseLocalDate(to)?.toISOString(), page, pageSize,
  }, signal), [query, searchMode, action, from, to, page, pageSize]);
  const { data, error, reload } = useAdminData(loader, context.isPlatformAdmin);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin) return <AdminNotice tone="error">当前账号无权查看操作记录。</AdminNotice>;
  const filter = (setter: (value: string) => void) => (value: string) => { setter(value); setPage(1); };
  const rangeLabel = auditTimeRangeLabel(timeRange);
  const draftFrom = draftRange && parseLocalDate(draftRange.from);
  const draftTo = draftRange && parseLocalDate(draftRange.to);
  const rangeError = draftRange && ((draftRange.from && !draftFrom) || (draftRange.to && !draftTo))
    ? '请输入有效的日期和时间。'
    : draftFrom && draftTo && draftFrom > draftTo ? '结束时间不能早于开始时间。' : '';
  function applyTimeRange(next: AuditTimeRange) {
    setTimeRange(next);
    setDraftRange(null);
    setPage(1);
  }
  return <div className={`admin-screen admin-pagination-screen platform-audit-screen ${styles.screen}`}><section className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="操作记录"
      filters={<>
        <AdminListSearch debounceSearch searchLabel="搜索操作记录" searchPlaceholder={searchMode === 'target' ? '输入完整目标编号' : '操作者编号或目标编号'}
          searchValue={query} onSearchChange={filter(setQuery)} />
        <Select value={searchMode} onValueChange={filter(setSearchMode)}><SelectTrigger className="w-36" aria-label="搜索方式"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">模糊搜索</SelectItem><SelectItem value="target">完整目标编号</SelectItem></SelectContent>
        </Select>
        <Select value={action || 'all'} onValueChange={value => filter(setAction)(value === 'all' ? '' : value)}><SelectTrigger className="w-40" aria-label="筛选动作"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">所有动作</SelectItem>{Object.entries(auditActionLabels).filter(([key]) => !key.startsWith('identity_')).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}</SelectContent></Select>
        <Button id="audit-time-range-trigger" variant="outline" className={styles.range} onClick={() => setDraftRange(timeRange)}
          aria-label={rangeLabel ? `时间范围 ${rangeLabel}` : '时间范围'} title={rangeLabel || undefined}>
          <CalendarDays aria-hidden="true" />
          {from && to ? <span className="flex min-w-0 flex-wrap justify-center gap-x-2 font-mono">
            <span>{from.replace('T', ' ')}</span><span>至 {to.replace('T', ' ')}</span>
          </span> : rangeLabel || '时间范围'}
        </Button>
      </>}
      action={<div className="flex items-center gap-2">
        {rangeLabel ? <Button variant="outline" onClick={() => applyTimeRange(emptyTimeRange)}>清除时间</Button> : null}
        <Button variant="outline" onClick={() => void reload()}>刷新</Button>
      </div>} />
    <AdminPaginatedList footer={<AdminPaginationControls label="操作记录分页" pageSize={pageSize} pagination={getPagination(data?.total ?? 0, page, pageSize)} isTotalKnown={Boolean(data) && !error} isPending={!data && !error}
      onPageSelect={setPage} onPageSizeChange={value => { setPageSize(value); setPage(1); }} />}>
      <AdminDataTable label="操作记录列表" columns={columns}>{(tableColumns, visible) => <>
        {error ? <AdminDataTableState columns={tableColumns} title="操作记录加载失败" description={error} variant="error" onRetry={() => void reload()} />
          : !data ? <TableLoadingState columnCount={tableColumns.length} rowCount={5} label="正在加载操作记录" />
            : data.items.length ? data.items.map(row => {
              const actor = row.actor?.displayName || row.actor?.loginUsername || row.actorUserId || '未记录';
              const result = resultLabels[row.result ?? ''] ?? '已记录';
              return <TableRow key={row.id}>{visible.map(column => <AdminDataTableCell key={column.id} column={column}>
                {column.id === 'time' ? <span className="font-mono text-xs">{formatAccountTime(row.createdAt)}</span> : null}
                {column.id === 'actor' ? <AdminDataTableText>{actor}</AdminDataTableText> : null}
                {column.id === 'target' ? <AdminDataTableText>{auditObjectLabel(row)} · {row.targetName || <span className="font-mono">{compactAuditId(row.targetId)}</span>}</AdminDataTableText> : null}
                {column.id === 'event' ? <>
                  <AdminDataTableText className="font-medium">{auditActionLabel(row.action)}</AdminDataTableText>
                  {!visible.some(item => item.id === 'target') && <div className="text-xs text-muted-foreground">
                    <AdminDataTableText>{result} · {auditObjectLabel(row)} · {row.targetName || compactAuditId(row.targetId)}</AdminDataTableText>
                    <time dateTime={row.createdAt}>{formatAccountTime(row.createdAt)}</time>
                  </div>}
                  {!visible.some(item => item.id === 'actor') && <AdminDataTableText className="text-xs text-muted-foreground">操作者 {actor}</AdminDataTableText>}
                </> : null}
                {column.id === 'result' ? <span>{result}</span> : null}
                {column.id === 'actions' ? <Button id={`audit-detail-${row.id}`} size="sm" variant="outline" onClick={event => {
                  detailTrigger.current = event.currentTarget.id;
                  setDetail(row);
                }}>详情</Button> : null}
              </AdminDataTableCell>)}</TableRow>;
            }) : <AdminDataTableState columns={tableColumns} title="没有匹配的操作记录" description="调整搜索、动作或时间范围后重试。" variant="empty" />}
      </>}</AdminDataTable>
    </AdminPaginatedList>
    <AdminDialog open={draftRange !== null} size="compact" title="时间范围"
      returnFocusId="audit-time-range-trigger" onOpenChange={open => { if (!open) setDraftRange(null); }} footer={<>
        <Button variant="outline" onClick={() => setDraftRange(null)}>取消</Button>
        <Button disabled={Boolean(rangeError)} onClick={() => { if (draftRange && !rangeError) applyTimeRange(draftRange); }}>应用</Button>
      </>}>
      {draftRange ? <div className="grid gap-3">
        <label className="grid gap-1 text-sm">开始时间<DateTimePicker aria-label="开始时间" value={draftRange.from} onValueChange={from => setDraftRange({ ...draftRange, from })} /></label>
        <label className="grid gap-1 text-sm">结束时间<DateTimePicker aria-label="结束时间" value={draftRange.to} onValueChange={to => setDraftRange({ ...draftRange, to })} /></label>
        {rangeError ? <AdminNotice tone="error">{rangeError}</AdminNotice> : null}
      </div> : null}
    </AdminDialog>
    <AdminDialog open={detail !== null} title="操作详情" returnFocusId={detailTrigger.current} onOpenChange={open => { if (!open) setDetail(null); }} footer={<Button variant="outline" onClick={() => setDetail(null)}>关闭</Button>}>
      {detail ? <div className="grid gap-4 text-sm"><dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 [overflow-wrap:anywhere]">
        <dt className="text-muted-foreground">操作</dt><dd>{auditActionLabel(detail.action)}</dd>
        <dt className="text-muted-foreground">结果</dt><dd>{resultLabels[detail.result ?? ''] ?? '已记录'}</dd>
        <dt className="text-muted-foreground">时间</dt><dd className="font-mono">{formatAccountTime(detail.createdAt)}</dd>
        <dt className="text-muted-foreground">操作者</dt><dd>{detail.actor?.displayName || detail.actor?.loginUsername || '未记录姓名'}</dd>
        <dt className="text-muted-foreground">操作者编号</dt><dd className="break-all font-mono">{detail.actorUserId ?? '未记录'}</dd>
        <dt className="text-muted-foreground">目标类型</dt><dd>{auditObjectLabel(detail)}</dd>
        {detail.targetName ? <><dt className="text-muted-foreground">目标名称</dt><dd className="break-all">{detail.targetName}</dd></> : null}
        <dt className="text-muted-foreground">目标编号</dt><dd className="break-all font-mono">{detail.targetId}</dd>
        {auditDifference(detail.details).map((row, index) => <div className="contents" key={`${row.label}-${index}`}><dt className="text-muted-foreground">{row.label}</dt><dd className="break-all">{row.value}</dd></div>)}
      </dl>{!auditDifference(detail.details).length ? <p className="text-muted-foreground">此操作没有额外资料变更。</p> : null}</div> : null}
    </AdminDialog>
  </section></div>;
}
