'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { teachingBillingPath } from '@/lib/teaching-billing';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { ErrorMessage, Paging, useTheoryDirectory, useTheoryRequest, type PageData } from './theory/workspace';
import styles from './teaching-billing.module.css';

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
  const options = useTheoryDirectory<PageData<BillingOption>>(request, open ? `${teachingBillingPath}/options?${query}` : null, true, 'teaching', false);
  function choose(option: BillingOption | null) { setOpen(false); if (option?.id !== (value ?? undefined)) onChange(option); }
  return <div className={styles.filterField}>
    <span className={styles.fieldLabel}>{label}</span>
    <Popover open={open} onOpenChange={next => { setOpen(next); if (next) { setSearch(''); setPage(1); } }}>
      <PopoverTrigger asChild><Button type="button" variant="outline" aria-label={`${label}筛选`} title={value ? name || value : `全部${label}`} className={styles.optionTrigger}><span className="truncate">{value ? name || `已选${label}` : `全部${label}`}</span><ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /></Button></PopoverTrigger>
      <PopoverContent align="start" aria-label={`选择${label}`} className={styles.optionPopover}>
        <div className={styles.optionSearch}><AdminListSearch debounceSearch searchLabel={`搜索${label}`} searchPlaceholder={`搜索${label}名称`} searchValue={search} onSearchChange={value => { setSearch(value.trim()); setPage(1); }} /></div>
        <div className={styles.optionList} aria-label={`${label}候选`}>
          <Button type="button" variant="ghost" aria-pressed={!value} className="justify-start" onClick={() => choose(null)}>全部{label}</Button>
          {options.data?.items.map(item => <Button key={item.id} type="button" variant="ghost" aria-pressed={value === item.id} title={[item.name, item.className].filter(Boolean).join(' · ')} onClick={() => choose(item)}><span className={styles.optionLabel}><span>{item.name}</span>{item.className && <small>{item.className}</small>}</span></Button>)}
          {options.error ? <ErrorMessage message={options.error} retry={options.retry} /> : !options.data ? <ContentActivity label={`正在加载${label}`} /> : !options.data.items.length && <span className={styles.optionEmpty}>没有匹配的{label}。</span>}
        </div>
        {options.data && options.data.total > 20 && <Paging label={`${label}候选分页`} page={page} total={options.data.total} pageSize={20} onPageSelect={setPage} />}
      </PopoverContent>
    </Popover>
  </div>;
}
