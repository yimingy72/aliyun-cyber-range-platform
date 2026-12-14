'use client';

import { useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from '../shared/admin-dialog';
import { assessmentCategory } from './assessment-model';
import { contentApi, type PaperRow } from './content-model';
import { Paging, RecordsTable, useTheoryRead, useTheoryRequest, type PageData } from './workspace';
import styles from './workspace.module.css';

export type SelectedTaskPaper = { id: string; title: string; hasEnvironmentQuestions?: boolean };

export function TaskPaperPicker({ current, onClose, onSelect }: {
  current: SelectedTaskPaper | null; onClose: () => void; onSelect: (paper: SelectedTaskPaper) => void;
}) {
  const api = useTheoryRequest();
  const input = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<'platform' | 'mine'>('platform');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState(current);
  const query = new URLSearchParams({ view, page: String(page), pageSize: '20', search });
  const list = useTheoryRead<PageData<PaperRow>>(api.request, `${contentApi}/papers?${query}`);
  return <AdminDialog open title="选择试卷" size="wide" closeLabel="关闭选择试卷" initialFocusRef={input} className={styles.taskPaperPicker}
    onOpenChange={open => { if (!open) onClose(); }} footer={<>
      {selection && <span className={styles.selectedPaper} title={selection.title}>已选 {selection.title}</span>}
      <Button type="button" variant="outline" onClick={onClose}>取消</Button>
      <Button type="button" disabled={!selection || Boolean(list.error)} onClick={() => { if (selection) onSelect(selection); }}>确认试卷</Button>
    </>}>
    <div className={styles.taskPaperList}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1" data-cel-view-buttons="" role="group" aria-label="试卷来源">
          {([['platform', '平台试卷'], ['mine', '我的试卷']] as const).map(([value, label]) =>
            <Button key={value} type="button" size="sm" aria-pressed={view === value} variant={view === value ? 'secondary' : 'ghost'}
              onClick={() => { setView(value); setPage(1); }}>{label}</Button>)}
        </div>
        <form role="search" className={`${styles.librarySearch} max-w-56`} onSubmit={event => {
          event.preventDefault();
          setSearch(input.current?.value.trim() ?? '');
          setPage(1);
        }}>
          <Search className="size-4" aria-hidden="true" />
          <Input ref={input} type="search" aria-label="搜索试卷" placeholder="搜索卷名" maxLength={160} />
        </form>
      </div>
      <RecordsTable<PaperRow> label="候选试卷" rows={list.data?.items} id={row => row.id}
        footer={<Paging label="候选试卷分页" page={page} total={list.data?.total} isPending={!list.data && !list.error} onPageSelect={setPage} />}
        error={list.error} retry={list.retry} empty="没有符合条件的试卷。" columns={[
          { id: 'pick', label: '选择', width: '7%', minWidth: '3.5rem', priority: 'primary' },
          { id: 'title', label: '试卷', width: '49%', minWidth: '12rem', priority: 'primary' },
          { id: 'category', label: '题卷类型', width: '18%', minWidth: '7rem', priority: 'secondary' },
          { id: 'count', label: '题数', width: '12%', minWidth: '4.5rem', priority: 'secondary', align: 'left' },
          { id: 'points', label: '总分', width: '14%', minWidth: '5.5rem', priority: 'secondary', align: 'left' },
        ]} cell={(row, column) => {
          if (column === 'pick') return <input type="radio" id={`task-paper-${row.versionId}`} name="task-paper-version" aria-label={`选择 ${row.title}`}
            checked={selection?.id === row.versionId} onChange={() => setSelection({ id: row.versionId, title: row.title, hasEnvironmentQuestions: row.hasEnvironmentQuestions })} />;
          if (column === 'title') return <label htmlFor={`task-paper-${row.versionId}`} className="block cursor-pointer">
            <span className={styles.multilineTitle} title={row.title}>{row.title}</span>
            <span className={styles.compactMeta}>{assessmentCategory(row.category)} · {row.questionCount} 题 · {row.totalPoints} 分</span>
          </label>;
          if (column === 'category') return assessmentCategory(row.category);
          return <span className="font-mono tabular-nums">{column === 'count' ? row.questionCount : row.totalPoints}</span>;
        }} />
    </div>
  </AdminDialog>;
}
