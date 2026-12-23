'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useEffect, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { contentApi } from './content-model';
import { ErrorMessage, useTheoryRead, useTheoryRequest } from './workspace';
import styles from './content-catalog.module.css';

export function QuestionTagPicker({ value, onChange, disabled }: {
  value: string[]; onChange: (tags: string[]) => void; disabled?: boolean;
}) {
  const { request } = useTheoryRequest();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [added, setAdded] = useState<string[]>([]);
  const next = name.trim();
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(next), 180);
    return () => window.clearTimeout(timer);
  }, [next]);
  const query = search ? `?${new URLSearchParams({ search })}` : '';
  const candidates = useTheoryRead<{ items: string[]; truncated: boolean }>(request, open ? `${contentApi}/question-tags${query}` : null);
  const options = [...new Set([...value, ...added, ...(candidates.data?.items ?? [])])]
    .filter(tag => tag.toLowerCase().includes(next.toLowerCase()));
  const limit = value.length >= 20;
  function add() {
    if (!next || value.includes(next) || limit) return;
    setAdded(previous => previous.includes(next) ? previous : [...previous, next]);
    onChange([...value, next]);
    setName('');
  }
  return <div className="grid min-w-0 content-start gap-1.5">
    <span className={styles.fieldTitle}>标签</span>
    <DropdownMenu open={open} onOpenChange={visible => { setOpen(visible); if (!visible) setName(''); }}>
      <DropdownMenuTrigger asChild><Button type="button" variant="outline" disabled={disabled} aria-label="选择题目标签" className="min-w-0 justify-between">
        <span className="truncate">{value.join('、') || '选择标签'}</span><ChevronDown aria-hidden="true" />
      </Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72" aria-label="题目标签">
        <div className="max-h-44 overflow-y-auto">
          {options.map(tag => <DropdownMenuCheckboxItem key={tag} checked={value.includes(tag)} disabled={limit && !value.includes(tag)}
            onSelect={event => event.preventDefault()} onCheckedChange={checked => onChange(checked ? [...value, tag] : value.filter(item => item !== tag))}>{tag}</DropdownMenuCheckboxItem>)}
          {!candidates.data && !candidates.error && <ContentActivity label="正在加载标签" />}
          {candidates.data && !options.length && <p className="px-2 py-1 text-sm text-muted-foreground">{next ? '没有匹配的标签' : '暂无标签'}</p>}
          {candidates.data?.truncated && <p className="px-2 py-1 text-sm text-muted-foreground">候选超过 50 个，请输入名称缩小范围。</p>}
          <ErrorMessage message={candidates.error} retry={candidates.retry} />
        </div>
        <DropdownMenuSeparator />
        <div className="flex items-center gap-2 p-2" onKeyDown={event => { if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation(); }}>
          <Input aria-label="搜索或新建标签" placeholder="搜索或新建标签" maxLength={48} value={name} onChange={event => setName(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }} />
          <Button type="button" size="sm" variant="outline" aria-label="添加题目标签" disabled={!next || limit || value.includes(next)} onClick={add}><Plus aria-hidden="true" /></Button>
        </div>
        {limit && <p role="status" className="px-2 pb-1 text-sm">已选择 20 个标签</p>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
