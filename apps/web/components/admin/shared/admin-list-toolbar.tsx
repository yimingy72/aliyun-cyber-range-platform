'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';

import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { AdminWorkbenchControls } from './admin-workbench-controls';
import { AdminWorkbenchIcon, type WorkbenchIconProps } from './admin-workbench-icon';

export type AdminListToolbarView = {
  value: string;
  label: string;
  icon?: WorkbenchIconProps;
};

interface AdminListToolbarBaseProps {
  searchValue: string;
  onSearchChange: (value: string) => void;
  searchLabel: string;
  searchPlaceholder: string;
  debounceSearch?: boolean;
  searchResetKey?: number;
  children: ReactNode;
  action?: ReactNode;
  searchControls?: ReactNode;
  filtersAtStart?: boolean;
  compactViewAction?: boolean;
  listTitle?: string;
}

type AdminListToolbarProps =
  | (AdminListToolbarBaseProps & {
      views: AdminListToolbarView[];
      activeView: string;
      onViewChange: (view: string) => void;
    })
  | (AdminListToolbarBaseProps & {
      views?: undefined;
      activeView?: undefined;
      onViewChange?: undefined;
    });

export function AdminListSearch({
  searchLabel,
  searchPlaceholder,
  searchValue,
  onSearchChange,
  debounceSearch = false,
}: Pick<AdminListToolbarBaseProps, 'searchLabel' | 'searchPlaceholder' | 'searchValue' | 'onSearchChange' | 'debounceSearch'>) {
  const [draft, setDraft] = useState(searchValue);
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const submitted = useRef<string | undefined>(undefined);
  const commit = useRef(onSearchChange);
  commit.current = onSearchChange;

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!debounceSearch) return;
    const ownUpdate = submitted.current === searchValue;
    submitted.current = undefined;
    if (ownUpdate) return;
    window.clearTimeout(timer.current);
    setDraft(searchValue);
  }, [debounceSearch, searchValue]);

  function sendSearch(value: string) {
    submitted.current = value;
    commit.current(value);
  }

  function queueSearch(value: string) {
    window.clearTimeout(timer.current);
    if (!composing.current && value !== searchValue) {
      timer.current = window.setTimeout(() => sendSearch(value), 180);
    }
  }

  return (
    <div className="admin-list-search relative w-full sm:w-60 max-w-full">
      <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        aria-label={searchLabel}
        className="pl-8"
        onChange={event => {
          const value = event.currentTarget.value;
          if (!debounceSearch) { onSearchChange(value); return; }
          setDraft(value);
          queueSearch(value);
        }}
        onCompositionStart={debounceSearch ? () => {
          composing.current = true;
          window.clearTimeout(timer.current);
        } : undefined}
        onCompositionEnd={debounceSearch ? event => {
          composing.current = false;
          const value = event.currentTarget.value;
          setDraft(value);
          queueSearch(value);
        } : undefined}
        onKeyDown={debounceSearch ? event => {
          if (event.key !== 'Enter' || composing.current || event.nativeEvent.isComposing) return;
          window.clearTimeout(timer.current);
          if (draft !== searchValue && draft !== submitted.current) sendSearch(draft);
        } : undefined}
        placeholder={searchPlaceholder}
        type="search"
        value={debounceSearch ? draft : searchValue}
      />
    </div>
  );
}

export function AdminListViewTabs({ label, views }: { label: string; views: readonly AdminListToolbarView[] }) {
  return (
    <TabsList aria-label={label} variant="line">
      {views.map(({ value, label, icon }) => (
        <TabsTrigger key={value} value={value}>
          {icon && <AdminWorkbenchIcon {...icon} />}
          {label}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

export function AdminListToolbar(props: AdminListToolbarProps) {
  const search = (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 max-sm:w-full" data-testid="admin-list-toolbar-search-controls">
      <AdminListSearch key={props.debounceSearch ? `${props.activeView ?? ''}:${props.searchResetKey ?? 0}` : undefined} {...props} />
      {props.searchControls}
    </div>
  );
  const actions = props.action && (
    <div className={cn('flex max-w-full shrink-0', props.compactViewAction ? 'justify-start' : 'w-36 justify-end')}
      data-testid="admin-list-toolbar-view-action">{props.action}</div>
  );

  if (props.views) {
    return (
      <Tabs className="min-h-0 flex-1 gap-3" onValueChange={props.onViewChange} value={props.activeView}>
        <AdminWorkbenchControls title={props.listTitle} views={<AdminListViewTabs label={props.searchLabel + '视图'} views={props.views} />}
          actions={actions} filters={search} filtersAtStart={props.filtersAtStart} />
        <TabsContent className="admin-list-toolbar-panel flex min-h-0 flex-1 flex-col" value={props.activeView}>
          {props.children}
        </TabsContent>
      </Tabs>
    );
  }

  return (
    <>
      <AdminWorkbenchControls title={props.listTitle} actions={props.compactViewAction ? actions : props.action} filters={search} filtersAtStart={props.filtersAtStart} />
      {props.children}
    </>
  );
}
