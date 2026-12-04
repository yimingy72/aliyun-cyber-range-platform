'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { teachingBillingPath } from '@/lib/teaching-billing';
import { ErrorMessage, Paging, useTheoryRead, useTheoryRequest, type PageData } from './theory/workspace';

export type BillingOption = { id: string; name: string; className?: string };
export function TeachingBillingFilter({ label, kind, classId, value, name, request, onChange }: {
  label: string; kind: 'classes' | 'learners' | 'tasks'; classId: string | null; value: string | null; name?: string;
  request: ReturnType<typeof useTheoryRequest>['request']; onChange: (option: BillingOption | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const query = new URLSearchParams({ kind, page: String(page), pageSize: '20' });
  if (classId && kind !== 'classes') query.set('classId', classId);
  if (search.trim()) query.set('search', search.trim());
  const options = useTheoryRead<PageData<BillingOption>>(request, open ? `${teachingBillingPath}/options?${query}` : null);
  function choose(option: BillingOption | null) { setOpen(false); onChange(option); }
  return <div className="grid min-w-0 gap-1">
    <span className="text-sm font-semibold">{label}</span>
    <Popover open={open} onOpenChange={next => { setOpen(next); if (next) { setSearch(''); setPage(1); } }}>
      <PopoverTrigger asChild><Button type="button" variant="outline" aria-label={`${label}筛选`} className="w-full justify-start font-normal"><span className="truncate">{value ? name || `已选${label}` : `全部${label}`}</span></Button></PopoverTrigger>
      <PopoverContent aria-label={`选择${label}`} className="grid w-80 gap-2">
        <Input aria-label={`搜索${label}`} placeholder={`搜索${label}名称`} value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} />
        <div className="grid max-h-60 gap-1 overflow-y-auto" aria-label={`${label}候选`}>
          <Button type="button" variant="ghost" aria-pressed={!value} className="justify-start" onClick={() => choose(null)}>全部{label}</Button>
          {options.data?.items.map(item => <Button key={item.id} type="button" variant="ghost" aria-pressed={value === item.id} className="justify-start" onClick={() => choose(item)}><span className="truncate">{item.name}{item.className && ` · ${item.className}`}</span></Button>)}
          {options.error ? <ErrorMessage message={options.error} retry={options.retry} /> : !options.data ? <ContentActivity label="正在加载" /> : !options.data.items.length && <span>没有匹配的{label}。</span>}
        </div>
        {options.data && options.data.total > 20 && <Paging label={`${label}候选分页`} page={page} total={options.data.total} onPageSelect={setPage} />}
      </PopoverContent>
    </Popover>
  </div>;
}
