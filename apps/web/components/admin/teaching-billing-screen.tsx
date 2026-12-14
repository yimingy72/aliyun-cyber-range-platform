'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ChevronDown, RefreshCw, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { OpenStackPricingListResponse } from '@/lib/admin-types';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { rangeClassBillingPath, teachingBillingPath, type TeachingBillingPage, type TeachingBillingSummary, type TeachingBillingView } from '@/lib/teaching-billing';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminQueryLink } from './shared/admin-query-link';
import { TeachingBillingItemsTable, TeachingBillingSummaryTable } from './teaching-billing-tables';
import { TeachingBillingFilter, type BillingOption } from './teaching-billing-filter';
import { Choice, dateLabel, Field, useTheoryDirectory, useTheoryRequest } from './theory/workspace';
import styles from './teaching-billing.module.css';
import ledger from './billing-tables.module.css';

const states = [['all', '全部状态'], ['billed', '已出账'], ['pending', '未出账'], ['shared', '共享费用'], ['needs_review', '待核对']] as const;
const modes = [['all', '全部环境'], ['single', '单机'], ['range', '编排']] as const;
const views = [['classes', '班级汇总'], ['learners', '学员费用'], ['items', '费用明细']] as const;
const filters = ['classId', 'learnerId', 'taskId', 'billCycle', 'status', 'mode'] as const;
const advanced = ['learnerId', 'taskId', 'mode'] as const;
const labels = { classId: '班级', learnerId: '学员', taskId: '任务', billCycle: '账期', status: '出账与归属', mode: '环境类型' };
type OptionKey = 'classId' | 'learnerId' | 'taskId';
type BillingModule = 'range' | 'teaching';

export function TeachingBillingScreen({ module }: { module: BillingModule }) {
  const api = useTheoryRequest();
  return <TeachingBillingContent key={`${module}:${api.source}`} module={module} api={api} />;
}

function TeachingBillingContent({ module, api }: { module: BillingModule; api: ReturnType<typeof useTheoryRequest> }) {
  const params = useSearchParams();
  const workspaceContext = useCloudWorkspace();
  const isOpenStack = workspaceContext?.workspace?.provider === 'openstack';
  const [pricingStatus, setPricingStatus] = useState<'configured' | 'unconfigured' | null>(null);
  const base = module === 'range' ? rangeClassBillingPath : teachingBillingPath;
  const { request, canOpen } = api;
  const [names, setNames] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState(() => advanced.some(key => params.has(key)));
  const advancedId = useId();
  const { pageSize: preferredSize, setPageSize } = useAdminPageSize();
  const requestedSize = Number(params.get('pageSize'));
  const pageSize = requestedSize === 20 || requestedSize === 50 || requestedSize === 100 ? requestedSize : preferredSize;
  const view = views.find(([key]) => key === params.get('view'))?.[0] ?? 'classes';
  const requestedPage = Number(params.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 && requestedPage <= Math.floor(Number.MAX_SAFE_INTEGER / 100) ? requestedPage : 1;
  const query = new URLSearchParams({ view, page: String(page), pageSize: String(pageSize) });
  for (const key of filters) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  const allowed = canOpen(base);
  const result = useTheoryDirectory<TeachingBillingPage>(request, allowed ? `${teachingBillingPath}?${query}` : null, true, 'teaching', false);
  useEffect(() => {
    if (!allowed || !isOpenStack) return;
    let active = true;
    void request<OpenStackPricingListResponse>('/admin/billing/openstack-pricing')
      .then(res => { if (active) setPricingStatus(res.pricingStatus); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [allowed, isOpenStack, request, workspaceContext?.workspace?.id]);
  const rows = result.data;
  const error = allowed ? result.error : '当前账号无权查看此范围的费用。';
  const pending = !rows && !error;
  const parent = parseAdminReturnTo(params.get('returnTo'));
  const back = parent?.pathname === base ? `${base}${parent.search}` : null;
  function href(changes: Record<string, string | null>, returnTo = back) {
    const next = new URLSearchParams(query);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value); else next.delete(key);
    }
    if (returnTo) next.set('returnTo', returnTo);
    return `${base}?${next}`;
  }
  function drill(row: TeachingBillingSummary, next: TeachingBillingView) {
    return href({ view: next, classId: row.classId, learnerId: row.learnerId, page: null }, href({}));
  }
  function switchView(next: TeachingBillingView) {
    return href({ view: next, page: null, learnerId: next === 'classes' ? null : query.get('learnerId') }, null);
  }
  const pagination = getPagination(rows?.total ?? 0, page, pageSize);
  const queryKey = query.toString();
  useEffect(() => {
    if (rows?.page === page && pagination.page !== page) window.history.replaceState(null, '', href({ page: String(pagination.page) }));
  }, [rows, page, pagination.page, queryKey, back, base]);
  function changeFilter(key: string, value: string | null) {
    const changes: Record<string, string | null> = { [key]: value, page: null };
    if (key === 'classId') { changes.learnerId = null; changes.taskId = null; }
    const next = href(changes, null);
    if (next !== `${base}${params.size ? `?${params}` : ''}`) window.history.pushState(null, '', next);
  }
  function selectOption(key: OptionKey, option: BillingOption | null) {
    if (option) setNames(previous => ({ ...previous, [`${key}:${option.id}`]: option.name }));
    changeFilter(key, option?.id ?? null);
  }
  const row = rows?.items[0];
  function optionName(key: OptionKey) {
    const value = query.get(key);
    return names[`${key}:${value}`] || (key === 'classId' ? row?.className : key === 'learnerId' ? row?.username : row && 'taskTitle' in row ? row.taskTitle : null) || undefined;
  }
  function optionFilter(key: OptionKey, kind: 'classes' | 'learners' | 'tasks') {
    return <TeachingBillingFilter key={`${kind}:${key === 'classId' ? '' : query.get('classId') ?? ''}`} label={labels[key]} kind={kind}
      classId={query.get('classId')} value={query.get(key)} name={optionName(key)} request={request} onChange={option => selectOption(key, option)} />;
  }
  function conditionLabel(key: typeof filters[number]) {
    const value = query.get(key)!;
    if (key === 'status') return states.find(([state]) => state === value)?.[1] ?? value;
    if (key === 'mode') return modes.find(([mode]) => mode === value)?.[1] ?? value;
    if (key === 'billCycle') return value;
    return optionName(key) || value;
  }
  const activeFilters = filters.filter(key => query.has(key));
  const advancedCount = advanced.filter(key => query.has(key)).length;
  const lastUpdate = rows && rows.view !== 'items' ? rows.items.reduce<string | null>((latest, item) =>
    item.latestLineUpdatedAt && (!latest || item.latestLineUpdatedAt > latest) ? item.latestLineUpdatedAt : latest, null) : null;
  return <div className={`admin-screen admin-pagination-screen ${ledger.page}`}><section className={`admin-workbench-surface admin-pagination-surface ${styles.screen}`}>
    <AdminPageHeader title={module === 'range' ? '班级费用' : '账单费用'}
      description={isOpenStack ? '按币种汇总内部估算费用。' : '按币种汇总税前费用。'}
      filters={allowed && <nav aria-label="费用视图" className={`admin-view-links ${styles.views}`}>
        {views.map(([key, label]) => <Button asChild key={key} variant="ghost" size="sm"><AdminQueryLink aria-current={view === key ? 'page' : undefined} href={switchView(key)}>{label}</AdminQueryLink></Button>)}
      </nav>}
      action={<>
        {isOpenStack && <Badge variant="outline">内部估算</Badge>}
        {isOpenStack && pricingStatus === 'unconfigured' && <Badge variant="secondary">未配置单价</Badge>}
        {back && <Button asChild variant="outline" size="sm"><AdminQueryLink href={back}>返回上一级</AdminQueryLink></Button>}
        {allowed && <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void result.retry()}><RefreshCw aria-hidden="true" />刷新</Button>}
      </>} />
    {allowed && isOpenStack && pricingStatus === 'unconfigured' ? (
      <AdminNotice tone="warning" className="mb-3">未配置单价：当前 OpenStack 空间尚未配置内部估算单价，暂按现有记录展示。</AdminNotice>
    ) : null}
    {allowed && <div className={styles.filters} aria-label="费用筛选">
      <div className={styles.primaryFilters}>
        {optionFilter('classId', 'classes')}
        <Field label="出账与归属"><Choice label="出账与归属" values={states} value={query.get('status') || 'all'} onChange={value => changeFilter('status', value === 'all' ? null : value)} /></Field>
        <BillingCycleFilter key={query.get('billCycle') ?? ''} value={query.get('billCycle') ?? ''} onQuery={value => changeFilter('billCycle', value)} />
        <Button type="button" variant={advancedCount ? 'secondary' : 'outline'} size="sm" aria-expanded={expanded} aria-controls={advancedId} onClick={() => setExpanded(value => !value)}>
          更多条件{advancedCount ? `（${advancedCount}）` : ''}<ChevronDown aria-hidden="true" className={expanded ? 'rotate-180' : undefined} />
        </Button>
      </div>
      <div id={advancedId} hidden={!expanded} className={styles.advancedFilters}>
        {optionFilter('learnerId', 'learners')}
        <Field label="环境类型"><Choice label="环境类型" values={modes} value={query.get('mode') || 'all'} onChange={value => changeFilter('mode', value === 'all' ? null : value)} /></Field>
        {optionFilter('taskId', 'tasks')}
      </div>
      {activeFilters.length > 0 && <div className={styles.conditions} aria-label="当前筛选">
        {activeFilters.map(key => <Button type="button" size="sm" variant="outline" key={key} aria-label={`清除${labels[key]}筛选`} title={`${labels[key]} · ${conditionLabel(key)}`} onClick={() => changeFilter(key, null)}>
          <span className="truncate">{labels[key]} · {conditionLabel(key)}</span><X aria-hidden="true" />
        </Button>)}
        <Button asChild variant="ghost" size="sm"><AdminQueryLink href={`${base}?${new URLSearchParams({ view, pageSize: String(pageSize) })}`}>清除筛选</AdminQueryLink></Button>
      </div>}
    </div>}
    {lastUpdate && <p className={styles.updated}>账单最近更新于 <time dateTime={lastUpdate}>{dateLabel(lastUpdate)}</time></p>}
    <AdminPaginatedList className={`admin-records-list ${ledger.list} ${view === 'items' ? ledger.items : ledger.summary}`} scrollKey={query.toString()} rowsReady={Boolean(rows) && !error}
      footer={<AdminPaginationControls label={view === 'classes' ? '班级费用分页' : view === 'learners' ? '学员费用分页' : '费用明细分页'}
        pagination={pagination} pageSize={pageSize} isTotalKnown={Boolean(rows)} isPending={pending}
        onPageSizeChange={next => { setPageSize(next); window.history.pushState(null, '', href({ pageSize: String(next), page: null })); }}
        onPageSelect={next => window.history.pushState(null, '', href({ page: String(next) }))} />}>
      {view === 'items' ? <TeachingBillingItemsTable rangeDirectory={module === 'range'} isInternalEstimate={isOpenStack} rows={rows?.view === 'items' ? rows.items : undefined} error={error} retry={result.retry} /> :
        <TeachingBillingSummaryTable rangeDirectory={module === 'range'} isInternalEstimate={isOpenStack} rows={rows?.view === view ? rows.items : undefined} view={view} target={drill} error={error} retry={result.retry} />}
    </AdminPaginatedList>
  </section></div>;
}

function BillingCycleFilter({ value, onQuery }: { value: string; onQuery: (value: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [hasMonth, setHasMonth] = useState(Boolean(value));
  return <form className={styles.cycle} aria-label="账期筛选" onSubmit={event => {
    event.preventDefault();
    onQuery(String(new FormData(event.currentTarget).get('billCycle') || '') || null);
  }}>
    <label htmlFor={inputId}><span>账期</span><span className={styles.monthInput} data-empty={!hasMonth}>
      <Input ref={input} id={inputId} aria-label="账期" type="month" name="billCycle" min="0001-01" max="9999-12" defaultValue={value} onChange={event => setHasMonth(Boolean(event.target.value))} />
      {!hasMonth && <span className={styles.monthPlaceholder} aria-hidden="true">全部账期</span>}
    </span></label>
    {hasMonth && <Button type="button" variant="ghost" size="icon-sm" aria-label="清空账期" onClick={() => {
      if (input.current) { input.current.value = ''; input.current.focus(); }
      setHasMonth(false);
    }}><X aria-hidden="true" /></Button>}
    <Button type="submit" variant="outline" size="sm">查询</Button>
  </form>;
}
