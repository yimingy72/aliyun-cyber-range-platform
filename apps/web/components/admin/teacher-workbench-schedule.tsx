'use client';

import { AsyncContentState } from './shared/async-content-state';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import { AdminRouteLink } from './shared/admin-route-link';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { ArrowRight, CalendarDays, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { teachingWorkbenchHref } from '@/lib/platform-management-navigation';
import { adminAreaTone } from '@/lib/admin-modules';
import type { SchedulePeriod, TeachingSchedule, TeachingScheduleItem } from '@/lib/workbench-api';
import { taskKindLabel } from './theory/assessment-model';
import { AdminNotice } from './shared/admin-notice';
import styles from './workbench-home-screen.module.css';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const monthDay = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' });
function dayAt(date: Date, offset: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}
function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function overlaps(item: TeachingScheduleItem, start: Date, end: Date) {
  return Date.parse(item.opensAt) < end.getTime() && Date.parse(item.closesAt) > start.getTime();
}
function periodCount(period?: SchedulePeriod) {
  if (!period) return '—';
  return period.total ?? (period.more ? `${period.items.length}+` : period.items.length);
}

type ModuleVariant = 'teaching' | 'task' | 'range' | 'accounts';

function ModuleArt({ kind }: { kind: ModuleVariant }) {
  return <svg aria-hidden="true" focusable="false" className={styles.moduleArt} viewBox="0 0 78 70" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="miter">
    {kind === 'range' && <>
      <path d="M13 17h49v37H13z" fill="currentColor" stroke="none" />
      <path d="M9 12h49v37H9z" fill="var(--card)" />
      <path d="M9 12h49v9H9z" fill="var(--art-yellow)" />
      <path d="M27 28h12v10H27zM50 46h16v13H50z" fill="var(--art-blue)" />
      <path d="M33 38v15h17M62 33h8m-4-4v8M3 57h14" />
    </>}
    {kind === 'accounts' && <>
      <path d="M13 20h54v36H13z" fill="currentColor" stroke="none" />
      <path d="M9 16h54v36H9z" fill="var(--card)" />
      <path d="M9 16h54v7H9z" fill="var(--art-blue)" />
      <circle cx="23" cy="32" r="4" fill="var(--art-yellow)" />
      <path d="M16 45q0-8 7-8t7 8ZM36 31h18m-18 7h13m-13 7h18" />
    </>}
    {kind === 'teaching' && <>
      <path d="M13 22h49v39H13z" fill="currentColor" stroke="none" />
      <path d="M9 17h49v39H9z" fill="var(--card)" />
      <path d="M9 17h49v9H9z" fill="var(--art-blue)" />
      <path d="M18 34h9v9h-9zM34 34h16M34 41h12M18 49h32" />
      <path d="m48 8 7-6 15 20-7 5Z" fill="var(--art-yellow)" />
    </>}
    {kind === 'task' && <>
      <path d="M21 7h38v55H21z" fill="currentColor" stroke="none" />
      <path d="M17 3h38v55H17z" fill="var(--card)" />
      <path d="M24 3h24v9H24z" fill="var(--art-green)" />
      <path d="m24 23 4 4 8-9M24 37h23M24 45h18" />
      <path d="m51 36 19 11-9 2-3 9Z" fill="var(--art-yellow)" />
    </>}
  </svg>;
}

export function WorkbenchModuleCard({ variant, title, description, metrics, href, actionLabel }: {
  variant: ModuleVariant; title: string; href: string; actionLabel: string;
  description?: string; metrics?: readonly { value: number | string; label: string }[];
}) {
  return <section className={styles.teachingModule} data-module={variant} data-area-tone={adminAreaTone(href)}>
    <header><div><h2>{title}</h2>{description && <p>{description}</p>}</div><ModuleArt kind={variant} /></header>
    {metrics && metrics.length > 0 && <div className={styles.moduleMetrics}>{metrics.map(metric =>
      <span key={metric.label}><strong>{metric.value}</strong>{metric.label}</span>)}</div>}
    <AdminRouteLink href={href}>{actionLabel}<ArrowRight aria-hidden="true" /></AdminRouteLink>
  </section>;
}

export function WorkbenchModuleGrid({ children }: { children: ReactNode }) {
  return <div className={styles.teachingModules}>{children}</div>;
}

export function TeacherWorkbenchModules({ classEntry, taskEntry, classes, schedule, inline = false }: {
  classEntry: boolean; taskEntry: boolean; classes?: number | null; schedule?: TeachingSchedule; inline?: boolean;
}) {
  const cards = <>
    {classEntry && <WorkbenchModuleCard variant="teaching" title="班级与学员" description="查看班级名单与任课老师" href="/admin/teaching/classes"
      actionLabel="进入班级管理" metrics={[{ value: classes ?? '—', label: '管理班级' }]} />}
    {taskEntry && <WorkbenchModuleCard variant="task" title="班级任务" description="查看考核与练习安排" href="/admin/teaching/tasks"
      actionLabel="进入班级任务" metrics={[{ value: periodCount(schedule?.today), label: '今日安排' }, { value: schedule?.upcoming.total ?? '—', label: '未来 7 天' }]} />}
  </>;
  return inline ? cards : <WorkbenchModuleGrid>{cards}</WorkbenchModuleGrid>;
}
function todayTimes(start: Date, end: Date, day: Date) {
  const endsToday = end.toDateString() === day.toDateString();
  if (start < day) return endsToday ? [clock.format(end), '今日结束'] : ['全天', '持续开放'];
  return [clock.format(start), endsToday ? `${clock.format(end)} 结束` : '跨日开放'];
}

function ScheduleRow({ item, day, now, returnTo, today }: { item: TeachingScheduleItem; day: Date; now: Date; returnTo: string; today?: boolean }) {
  const start = new Date(item.opensAt);
  const end = new Date(item.closesAt);
  const status = now < start ? '待开始' : now >= end ? '已结束' : '进行中';
  const [time, detail] = today ? todayTimes(start, end, day)
    : [`${day.getMonth() + 1}/${day.getDate()}`, start < day ? '持续开放' : clock.format(start)];
  const spansDays = start.toDateString() !== end.toDateString();
  return <AdminRouteLink href={`/admin/teaching/tasks/${encodeURIComponent(item.id)}?${new URLSearchParams({ returnTo })}`} className={today ? styles.todayEvent : styles.upcomingEvent} aria-label={item.title}>
    <span className={styles.eventClock}>{time}<small>{detail}</small></span>
    <span className={styles.eventDescription}><span className={styles.eventHeading}><small>{taskKindLabel(item.kind)}</small><strong title={item.title}>{item.title}</strong></span>
      <span className={styles.eventMeta}>{item.className} · {status}</span>
      {!today && spansDays && <span className={styles.eventDeadline}>{monthDay.format(end)} {clock.format(end)} 结束</span>}
    </span><ChevronRight aria-hidden="true" />
  </AdminRouteLink>;
}

export function TeacherWorkbenchSchedule({ schedule, error, reload }: {
  schedule?: TeachingSchedule; error?: string | null; reload: () => void; showRefresh?: boolean; refreshing?: boolean;
}) {
  const params = useSearchParams();
  const [todaySort, setTodaySort] = useState<'opensAt' | 'closesAt'>('opensAt');
  const todayByStart = schedule?.today.items ?? [];
  const todayItems = todaySort === 'closesAt'
    ? schedule?.today.itemsByDeadline ?? [...todayByStart].sort((left, right) => Date.parse(left.closesAt) - Date.parse(right.closesAt))
    : todayByStart;
  const now = new Date(schedule?.serverNow ?? Date.now());
  const days = Array.from({ length: 7 }, (_, index) => dayAt(now, index + 1));
  const selected = days.find(day => dateKey(day) === params.get('date'));
  function workbenchHref(day?: Date) {
    return teachingWorkbenchHref(params, day ? dateKey(day) : null);
  }
  const returnTo = workbenchHref(selected);
  function selectDay(day?: Date) {
    window.history.replaceState(null, '', workbenchHref(day));
  }
  function taskListHref(day: Date, length: '1' | '7') {
    const query = new URLSearchParams({ scheduleDate: dateKey(day), scheduleDays: length,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, returnTo });
    return `/admin/teaching/tasks?${query}`;
  }
  const upcoming = schedule ? [...new Map([...schedule.today.items, ...schedule.upcoming.items]
    .filter(item => overlaps(item, days[0], dayAt(now, 8))).map(item => [item.id, item])).values()]
    .sort((first, second) => Date.parse(first.opensAt) - Date.parse(second.opensAt)) : [];
  const selectedPeriod = selected ? schedule?.days?.[days.indexOf(selected)] : undefined;
  const period = selected ? selectedPeriod : schedule?.upcoming.total != null ? schedule.upcoming : undefined;
  const visible = period?.items ?? (selected ? upcoming.filter(item => overlaps(item, selected, dayAt(selected, 1))) : upcoming);
  const partial = period?.more ?? Boolean(schedule?.upcoming.more || schedule?.today.more);
  const countLabel = period ? periodCount(period) : partial ? `已显示 ${visible.length}` : visible.length;
  const unavailable = Boolean(error || !schedule);
  return <div className={styles.agendaGrid}>
    <section className={styles.agendaPanel} aria-labelledby="workbench-agenda-today">
      <header className={styles.agendaHeading}><h2 id="workbench-agenda-today">今日安排</h2>
        {!unavailable && <span className={styles.agendaCount}>{periodCount(schedule?.today)}</span>}
        {!error && schedule?.today.more && <AdminRouteLink className={styles.agendaMore} href={taskListHref(dayAt(now, 0), '1')}>查看全部任务</AdminRouteLink>}
        <Select value={todaySort} onValueChange={value => setTodaySort(value === 'closesAt' ? 'closesAt' : 'opensAt')} disabled={unavailable}>
          <SelectTrigger className={styles.agendaSort} aria-label="今日安排排序"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="opensAt">按开始时间</SelectItem><SelectItem value="closesAt">按截止时间</SelectItem></SelectContent>
        </Select>
      </header>
      <div className={styles.todayBody}>{error ? <AdminNotice tone="error" actions={<Button variant="outline" size="sm" onClick={reload}>重试</Button>}>{error}</AdminNotice>
        : todayItems.length ? todayItems.map(item => <ScheduleRow key={item.id} item={item} day={dayAt(now, 0)} now={now} returnTo={returnTo} today />)
        : schedule ? <AsyncContentState variant="empty" icon={CalendarDays} title="今日暂无安排" /> : <div className={styles.agendaEmpty}><ContentActivity label="正在读取今日日程" /></div>}
      </div>
    </section>
    <section className={styles.agendaPanel} aria-labelledby="workbench-agenda-future">
      <header className={styles.agendaHeading}>
        <h2 id="workbench-agenda-future">未来 7 天</h2>
        {!unavailable && <span className={styles.agendaCount}>{countLabel} 项安排</span>}
        <div className={styles.agendaActions}>
          {selected && <button className={styles.clearDay} type="button" onClick={() => selectDay()}>查看全部日期</button>}
          {!unavailable && partial && <AdminRouteLink className={styles.agendaMore} href={taskListHref(selected ?? days[0], selected ? '1' : '7')}>查看全部任务</AdminRouteLink>}
        </div>
      </header>
      <div className={styles.weekStrip} role="group" aria-label="选择日程日期">{days.map((day, index) => {
        const exact = schedule?.days?.[index]?.total;
        const known = upcoming.filter(item => overlaps(item, day, dayAt(day, 1))).length;
        const summaryPartial = schedule?.upcoming.more || schedule?.today.more;
        const count = exact ?? known;
        const quantity = unavailable ? '—' : count ? `${count}${exact == null && summaryPartial ? '+' : ''} 项` : exact == null && summaryPartial ? '待查看' : '无安排';
        return <button type="button" key={day.getTime()} aria-label={`${monthDay.format(day)}，${quantity}`} aria-pressed={day === selected} data-has-events={!unavailable && count > 0 || undefined} disabled={unavailable} onClick={() => selectDay(day)}>
          <span>{weekday.format(day)}</span><strong>{day.getDate()}</strong><small>{quantity}</small></button>;
      })}</div>
      <div className={styles.upcomingBody}>{unavailable ? <div className={styles.agendaEmpty}>{error ? '日程暂不可用' : <ContentActivity label="正在读取未来日程" />}</div>
        : visible.length ? visible.map(item => <ScheduleRow key={item.id} item={item} day={selected ?? new Date(Math.max(Date.parse(item.opensAt), days[0].getTime()))} now={now} returnTo={returnTo} />)
        : <AsyncContentState variant="empty" icon={CalendarDays} title={partial ? '当前摘要中暂无安排' : selected ? '这一天暂无安排' : '未来 7 天暂无安排'} />}
      </div>
    </section>
  </div>;
}
