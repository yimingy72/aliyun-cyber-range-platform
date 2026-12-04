'use client';

import dynamic from 'next/dynamic';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { CalendarClock, ChevronDown, ClipboardList, MoreHorizontal, Play, Power } from 'lucide-react';
import { StatusBadge } from './shared/status-badge';
import { formatInstancePowerTime as time, instancePowerStatus } from '@/lib/instance-power-state';
import type { RangeInstance } from '@/lib/admin-types';

import type { InstancePowerDialogProps, InstancePowerMode } from './instance-power-dialog';

const InstancePowerDialog = dynamic(() => import('./instance-power-dialog').then(module => module.InstancePowerDialog));
const InstanceExpiryDialog = dynamic(() => import('./instance-expiry-dialog').then(module => module.InstanceExpiryDialog));

export function InstancePowerBadge({ instance }: { instance: RangeInstance }) {
  if (!instance.powerControl || instance.status !== 'running') return <StatusBadge status={instance.status} />;
  const control = instance.powerControl;
  return <div className="mt-1 space-y-1 text-xs">
    <StatusBadge status={instancePowerStatus(instance)} />
    {control.schedule?.status === 'scheduled' ? <p className="whitespace-normal">{control.schedule.action === 'resume' ? '预约恢复开机' : '预约节省停机'} · {time(control.schedule.at)}</p> : null}
    {control.error ? <p className="whitespace-normal text-destructive">{control.error}</p> : null}
    {control.schedule?.status === 'failed' ? <p className="whitespace-normal text-destructive">{control.schedule.message ?? '预约未完成，请查看启停任务。'}</p> : null}
  </div>;
}

type MenuProps = InstancePowerDialogProps & { label?: string; showPowerActions?: boolean; busy?: boolean; delegatedSchedule?: boolean; delegatedExpiry?: boolean;
  sources?: Pick<RangeInstance, 'status' | 'powerControl' | 'source' | 'teachingPowerAction'>[];
  children?: ReactNode; destructive?: ReactNode; onDialogClosed?: () => void; iconOnly?: boolean; triggerId?: string };

export function InstancePowerMenu(props: MenuProps) {
  return <InstancePowerMenuContent key={`${props.scopeKey}:${props.target.kind}:${props.target.id}`} {...props} />;
}

function InstancePowerMenuContent(props: MenuProps) {
  const fallbackId = useId();
  const triggerId = props.triggerId ?? fallbackId;
  const [mode, setMode] = useState<InstancePowerMode | null>(null);
  const [expiryOpen, setExpiryOpen] = useState(false);
  const label = props.label ?? '启停管理', showPower = props.showPowerActions !== false;
  const sources = props.sources?.filter(source => !['destroyed', 'create_failed'].includes(source.status)) ?? [];
  const busy = props.busy || sources.some(source => source.status !== 'running' || source.powerControl?.phase);
  const unknown = sources.some(source => source.powerControl?.state === 'unknown');
  const running = sources.length > 0 && sources.every(source => !source.powerControl || source.powerControl.state === 'running');
  const stopped = sources.length > 0 && sources.every(source => source.powerControl?.state === 'economical_stopped');
  const standardStopped = sources.some(source => source.powerControl?.state === 'stopped_standard');
  const batch = props.target.kind.endsWith('_batch'), suffix = batch ? '（整批）' : '';
  const privateControls = !props.sources?.some(row => row.source === 'class' || row.source === 'unknown');
  const teachingAction = props.target.kind === 'single' && sources.length === 1 && sources[0].source === 'class'
    ? sources[0].teachingPowerAction : null;
  const unavailable = busy || unknown;
  const schedule = showPower && privateControls || props.delegatedSchedule;
  const expiry = showPower && privateControls || props.delegatedExpiry;
  const scheduleResume = props.target.kind === 'single' && (stopped || standardStopped);
  return <>
    <DropdownMenu><DropdownMenuTrigger asChild><Button
      id={triggerId}
      aria-label={label === '更多' ? batch ? '更多批次操作' : '更多操作' : label} size={props.iconOnly ? 'icon-sm' : 'sm'}
      variant="outline" type="button" disabled={props.disabled || !props.token}>
      {props.iconOnly ? <MoreHorizontal aria-hidden="true" /> : <>{label}<ChevronDown aria-hidden="true" className="size-3" /></>}
    </Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60" onCloseAutoFocus={event => {
        if (mode || expiryOpen || document.querySelector('dialog[open], [role="dialog"][data-state="open"]')) event.preventDefault();
      }}>
        {showPower && (privateControls || teachingAction === 'economical_stop') && <DropdownMenuItem disabled={unavailable || stopped || standardStopped} onSelect={() => setMode('stop')}><Power aria-hidden="true" />节省停机{suffix}</DropdownMenuItem>}
        {schedule && <DropdownMenuItem disabled={unavailable || !scheduleResume && standardStopped} onSelect={() => setMode(scheduleResume ? 'schedule-resume' : 'schedule')}><CalendarClock aria-hidden="true" />{scheduleResume ? '预约恢复开机' : '预约节省停机'}{suffix}</DropdownMenuItem>}
        {showPower && (privateControls || teachingAction === 'resume') && <DropdownMenuItem disabled={unavailable || running} onSelect={() => setMode('resume')}><Play aria-hidden="true" />恢复开机{suffix}</DropdownMenuItem>}
        {(showPower || schedule) && <DropdownMenuItem onSelect={() => setMode('manage')}><ClipboardList aria-hidden="true" />{props.delegatedSchedule ? '管理启停预约' : batch ? '查看批次启停任务' : '查看启停任务'}</DropdownMenuItem>}
        {expiry && <>{(showPower || schedule) && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => setExpiryOpen(true)}><CalendarClock aria-hidden="true" />修改回收时间{suffix}</DropdownMenuItem></>}
        {(showPower || schedule || expiry) && props.children ? <DropdownMenuSeparator /> : null}
        {props.children}
        {props.destructive ? <>{showPower || props.children ? <DropdownMenuSeparator /> : null}{props.destructive}</> : null}
      </DropdownMenuContent></DropdownMenu>
    {mode && props.token ? <InstancePowerDialog key={`${props.scopeKey}:${props.target.kind}:${props.target.id}`} {...props} token={props.token} initialMode={mode} returnFocusId={triggerId}
      allowSchedule={Boolean(schedule)} scheduleOnly={props.delegatedSchedule} scheduleResume={scheduleResume}
      onClose={() => { setMode(null); props.onDialogClosed?.(); }} /> : null}
    {expiryOpen && props.token ? <InstanceExpiryDialog {...props} token={props.token} returnFocusId={triggerId}
      onClose={() => { setExpiryOpen(false); props.onDialogClosed?.(); }} /> : null}
  </>;
}
