'use client';

import { AdminQueryLink } from './shared/admin-query-link';
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { rangeClassBillingPath, teachingBillingPath, type TeachingBillingPage, type TeachingBillingSummary, type TeachingBillingView } from '@/lib/teaching-billing';
import { AdminWorkbenchControls } from './shared/admin-workbench-controls';
import { TeachingBillingItemsTable, TeachingBillingSummaryTable } from './teaching-billing-tables';
import { TeachingBillingFilter, type BillingOption } from './teaching-billing-filter';
import { Choice, dateLabel, Field, Paging, WorkPage, useTheoryRead, useTheoryRequest } from './theory/workspace';
import { AdminPaginatedList } from './shared/admin-paginated-list';

const candidates = [['classId', 'classes', '班级'], ['learnerId', 'learners', '学员'], ['taskId', 'tasks', '任务']] as const;
const states = [['all','全部状态'], ['billed','已出账'], ['pending','未出账'], ['shared','共享费用'], ['needs_review','待核对']] as const;
const modes = [['all','全部环境'], ['single','单机'], ['range','编排']] as const;
const views = [['classes', '班级汇总'], ['learners', '学员费用'], ['items', '费用明细']] as const;
const filters = ['classId', 'learnerId', 'taskId', 'billCycle', 'status', 'mode'] as const;

export function TeachingBillingScreen({ module }: { module: 'range' | 'teaching' }) {
  const params = useSearchParams();
  const base = module === 'range' ? rangeClassBillingPath : teachingBillingPath;
  const { request, canOpen, source } = useTheoryRequest();
  const [selection, setSelection] = useState<{ source: string; names: Record<string, string> }>();
  const view = views.find(([key]) => key === params.get('view'))?.[0] ?? 'classes';
  const requestedPage = Number(params.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const query = new URLSearchParams({ view, page: String(page) });
  for (const key of filters) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  const allowed = canOpen(base);
  const result = useTheoryRead<TeachingBillingPage>(request, allowed ? `${teachingBillingPath}?${query}` : null);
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
  function changeFilter(key: string, value: string | null) {
    const changes: Record<string, string | null> = { [key]: value, page: null };
    if (key === 'classId') { changes.learnerId = null; changes.taskId = null; }
    window.history.pushState(null, '', href(changes, null));
  }
  function selectOption(key: string, option: BillingOption | null) {
    if (option) setSelection(previous => ({ source, names: { ...(previous?.source === source ? previous.names : {}), [`${key}:${option.id}`]: option.name } }));
    changeFilter(key, option?.id ?? null);
  }
  const rows = result.data;
  const lastUpdate = rows && rows.view !== 'items' ? rows.items.reduce<string | null>((latest, item) =>
    item.latestLineUpdatedAt && (!latest || item.latestLineUpdatedAt > latest) ? item.latestLineUpdatedAt : latest, null) : null;
  const description = view !== 'items' && lastUpdate
    ? `按币种汇总税前费用，账单最近更新于 ${dateLabel(lastUpdate)}。`
    : '按币种汇总税前费用，可按班级和学员查看明细。';
  const row = rows?.items[0];
  const error = allowed ? result.error : '当前账号无权查看此范围的费用。';
  return <WorkPage paginated title={module === 'range' ? '班级费用' : '账单费用'} description={description}
    actions={back && <Button asChild variant="outline" size="sm"><AdminQueryLink href={back}>返回上一级</AdminQueryLink></Button>}>
    <AdminWorkbenchControls views={<nav aria-label="费用视图" className="flex gap-1">
      {views.map(([key, label]) => <Button asChild key={key} variant={view === key ? 'default' : 'outline'} size="sm"><AdminQueryLink aria-current={view === key ? 'page' : undefined} href={switchView(key)}>{label}</AdminQueryLink></Button>)}
    </nav>} actions={filters.some(key => query.has(key)) && <Button asChild variant="ghost" size="sm"><AdminQueryLink href={`${base}?view=${view}`}>清除筛选</AdminQueryLink></Button>} />
    {allowed && <div className="grid grid-cols-3 gap-3 xl:grid-cols-6 [&_[data-slot=select-trigger]]:w-full">
      {candidates.map(([key, kind, label]) => {
        const value = query.get(key);
        const name = (selection?.source === source && selection.names[`${key}:${value}`]) || (key === 'classId' ? row?.className : key === 'learnerId' ? row?.username : row && 'taskTitle' in row ? row.taskTitle : null);
        return <TeachingBillingFilter key={`${source}:${kind}`} label={label} kind={kind} classId={query.get('classId')} value={value} name={name || undefined} request={request} onChange={option => selectOption(key, option)} />;
      })}
      <Field label="出账与归属"><Choice label="出账与归属" values={states} value={query.get('status') || 'all'} onChange={value => changeFilter('status', value === 'all' ? null : value)} /></Field>
      <Field label="环境类型"><Choice label="环境类型" values={modes} value={query.get('mode') || 'all'} onChange={value => changeFilter('mode', value === 'all' ? null : value)} /></Field>
      <form key={`${source}:${query}`} className="flex min-w-0 items-end gap-1" onSubmit={event => {
      event.preventDefault(); const cycle = new FormData(event.currentTarget).get('billCycle');
      window.history.pushState(null, '', href({ billCycle: String(cycle || ''), page: null }));
    }}>
      <Field label="账期"><Input name="billCycle" className="min-w-0 font-mono" defaultValue={query.get('billCycle') ?? ''} placeholder="YYYY-MM" pattern="[0-9]{4}-(0[1-9]|1[0-2])" title="请输入年和月，如 2026-11" /></Field>
      <Button type="submit" variant="outline" size="sm">查询</Button>
      </form>
    </div>}
    <AdminPaginatedList className="admin-records-list" footer={<Paging label="班级费用分页" page={page} total={result.data?.total}
      pageSize={result.data?.pageSize} isPending={!result.data && !error} onPageSelect={next => window.history.pushState(null, '', href({ page: String(next) }))} />}>
      {view === 'items' ? <TeachingBillingItemsTable rangeDirectory={module === 'range'} rows={result.data?.view === 'items' ? result.data.items : undefined} error={error} retry={result.retry} /> :
        <TeachingBillingSummaryTable rangeDirectory={module === 'range'} rows={result.data?.view === view ? result.data.items : undefined} view={view} target={drill} error={error} retry={result.retry} />}
    </AdminPaginatedList>
  </WorkPage>;
}
