'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { Search } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { AdminPaginationControls, getPagination, type AdminPageSize } from '../admin-pagination';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminPaginatedList } from '../shared/admin-paginated-list';
import { contentApi, kinds, kindName, PAPER_QUESTION_LIMIT, questionDisplayText, selectionScoresPath, type Paper, type Question, type QuestionCategory, type QuestionRow, type Subquestion } from './content-model';
import { QuestionCategories } from './content-library-categories';
import { Choice, ErrorMessage, RecordsTable, useTheoryMutation, useTheoryRead, useTheoryRequest, type PageData } from './workspace';
import styles from './paper-editor.module.css';
import { QuestionWpPreview as MarkdownWp } from './question-wp';

export type SelectedQuestion = QuestionRow & { subquestions?: Omit<Subquestion, 'answers'>[] };
const theoryColumns: readonly AdminDataColumn[] = [
  { id: 'pick', label: '勾选', width: '7%', minWidth: '3.5rem', priority: 'primary' },
  { id: 'title', label: '题干', width: '49%', minWidth: '12rem', priority: 'primary' },
  { id: 'type', label: '题型', width: '12%', minWidth: '5.5rem', priority: 'secondary' },
  { id: 'creator', label: '创建人', width: '18%', minWidth: '7.5rem', priority: 'secondary' },
  { id: 'points', label: '默认分值', width: '14%', minWidth: '6rem', priority: 'secondary', align: 'left' },
];
const practicalColumns: readonly AdminDataColumn[] = [
  { id: 'pick', label: '勾选', width: '7%', minWidth: '3.5rem', priority: 'primary' },
  { id: 'title', label: '题目名称', width: '47%', minWidth: '12rem', priority: 'primary' },
  { id: 'creator', label: '创建人', width: '18%', minWidth: '7.5rem', priority: 'secondary' },
  { id: 'points', label: '默认分值', width: '14%', minWidth: '6rem', priority: 'secondary', align: 'left' },
  { id: 'wp', label: 'WP', width: '14%', minWidth: '5.5rem', priority: 'primary', align: 'left' },
];

export function PaperQuestionPicker({ existing, initialCategory, visibility, onCancel, onConfirm }: {
  existing: ReadonlyMap<string, string>;
  initialCategory: QuestionCategory;
  visibility: Paper['visibility'];
  onCancel: () => void;
  onConfirm: (questions: SelectedQuestion[]) => void;
}) {
  const api = useTheoryRequest();
  const selection = useTheoryMutation();
  const [view, setView] = useState('platform');
  const [category, setCategory] = useState(initialCategory);
  const [type, setType] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<AdminPageSize>(20);
  const [search, setSearch] = useState('');
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<QuestionRow[]>([]);
  const [wp, setWp] = useState<QuestionRow | null>(null);
  const wpTrigger = useRef<HTMLButtonElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const remaining = PAPER_QUESTION_LIMIT - existing.size;
  const newCount = selected.filter(row => !existing.has(row.id)).length;
  const replacing = newCount !== selected.length;
  const params = new URLSearchParams({ view, page: String(page), pageSize: String(pageSize) });
  params.set('category', category);
  if (type !== 'all') params.set('type', type);
  if (keyword) {
    params.set('q', keyword);
    params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
  const candidates = useTheoryRead<PageData<QuestionRow>>(api.request, `${contentApi}/questions?${params}`);

  return <AdminDialog open title="添加题目" size="wide" closeLabel="关闭添加题目" className={styles.pickerDialog} pending={selection.busy} initialFocusRef={input} onOpenChange={next => { if (!next) onCancel(); }}
    footer={<>
      <span className={styles.selectionCount} role="status">本次已选 {selected.length} 题</span>
      <Button type="button" variant="outline" disabled={selection.busy} onClick={onCancel}>取消</Button>
      <Button type="button" disabled={!selected.length || !!candidates.error || selection.busy} onClick={() => {
        const versionIds = selected.filter(row => row.type === 'practical').map(row => row.versionId);
        if (!versionIds.length) { onConfirm(selected); return; }
        void selection.run(async () => {
          const scores = await api.request<{ questionId: string; versionId: string; subquestions: Omit<Subquestion, 'answers'>[] }[]>(
            selectionScoresPath, 'POST', { versionIds });
          const byVersion = new Map(scores.map(item => [item.versionId, item]));
          return selected.map(row => {
            if (row.type !== 'practical') return row;
            const score = byVersion.get(row.versionId);
            if (score?.questionId !== row.id || !score.subquestions.length) throw new Error('选中的实操题版本不可用，请重新选择。');
            return { ...row, subquestions: score.subquestions };
          });
        }, onConfirm);
      }}>{selection.busy && <ContentActivity label="正在读取题目分值" />}{replacing ? '应用所选题目' : '添加所选题目'}</Button>
    </>}>
    <div className={styles.picker}>
      <ErrorMessage message={selection.error} />
      <div className={styles.pickerToolbar}>
        <QuestionCategories value={category} onChange={next => { setCategory(next); setPage(1); setType('all'); }} />
        <Choice label="候选来源" value={view} values={[['platform', '平台题库'], ['mine', '我的题库']]}
          onChange={next => { setPage(1); setView(next); }} />
        {category === 'theory' && <Choice label="候选题型" value={type} values={[['all', '全部题型'], ...kinds]}
          onChange={next => { setPage(1); setType(next); }} />}
        <form className={styles.search} role="search" aria-label="筛选候选题目" onSubmit={event => {
          event.preventDefault();
          setPage(1);
          setKeyword(search.trim());
        }}>
          <Search aria-hidden="true" />
          <Input ref={input} aria-label="搜索候选题目" type="search" enterKeyHint="search"
            placeholder={category === 'theory' ? '搜索题干、标签或创建人' : '搜索题名、标签或创建人'} maxLength={160} value={search} onChange={event => setSearch(event.target.value)} />
        </form>
      </div>
      <AdminPaginatedList className={styles.candidates} footer={<AdminPaginationControls label="候选题目分页"
        pageSize={pageSize} pagination={getPagination(candidates.data?.total ?? 0, page, pageSize)}
        isPending={!candidates.data && !candidates.error} isTotalKnown={Boolean(candidates.data)}
        onPageSizeChange={value => { setPage(1); setPageSize(value); }} onPageSelect={setPage} />}>
        <RecordsTable label="候选题目" rows={candidates.data?.items} error={candidates.error} retry={candidates.retry}
        empty={keyword || type !== 'all' ? '没有符合条件的候选题。' : `此题库暂无${category === 'theory' ? '理论题' : '实操题'}。`} id={row => row.id}
        columns={category === 'practical' ? practicalColumns : theoryColumns}
        cell={(row, key) => {
          const versionInPaper = existing.get(row.id);
          const newer = versionInPaper !== undefined && versionInPaper !== row.versionId;
          const name = questionDisplayText(row);
          if (key === 'title') return <>
            <div className={styles.candidateTitle}>
              <span className={styles.questionText} title={name}>{name}</span>
              {newer && <span className={styles.versionNote}>有新版</span>}
              {row.tags.length > 0 && <span className={styles.candidateTags} title={row.tags.join('、')}>{row.tags.join(' · ')}</span>}
            </div>
            <span className={styles.compactMeta} title={row.creator.displayName}>
              {kindName(row.type)} · {row.defaultPoints} 分 · {row.creator.displayName}
            </span>
          </>;
          if (key === 'type') return kindName(row.type);
          if (key === 'creator') return <AdminDataTableText>{row.creator.displayName}</AdminDataTableText>;
          if (key === 'wp') return row.hasWp && api.allowed('teaching.question.read')
            ? <Button type="button" size="sm" variant="outline" aria-label={`查看${row.title}的 WP`} onClick={event => {
              wpTrigger.current = event.currentTarget;
              setWp(row);
            }}>查看</Button>
            : <span className={styles.choiceState}>未提供</span>;
          if (key === 'points') return <span className={styles.number}>{row.defaultPoints}</span>;
          if (versionInPaper === row.versionId) return <Checkbox checked disabled title="已在卷中" aria-label={`${name}已在卷中`} />;
          if (visibility === 'public' && row.visibility === 'private') return <span className={styles.choiceState}>私有题目</span>;
          const checked = selected.some(item => item.id === row.id);
          return <Checkbox aria-label={newer ? `更新${name}到新版` : `选入${name}`} checked={checked}
            disabled={!checked && !newer && newCount >= remaining}
            onCheckedChange={value => setSelected(items => value
              ? [...items.filter(item => item.id !== row.id), row]
              : items.filter(item => item.id !== row.id))} />;
        }}
        />
      </AdminPaginatedList>
    </div>
    {wp && <QuestionWpPreview key={wp.versionId} row={wp} onClose={() => {
      setWp(null);
      requestAnimationFrame(() => wpTrigger.current?.focus());
    }} />}
  </AdminDialog>;
}

export function QuestionWpPreview({ row, onClose, returnLabel = '返回选题' }: { row: Pick<QuestionRow, 'id' | 'versionId' | 'title'>; onClose: () => void; returnLabel?: string }) {
  const api = useTheoryRequest();
  const query = new URLSearchParams({ versionId: row.versionId });
  const address = `${contentApi}/questions/${encodeURIComponent(row.id)}?${query}`;
  const detail = useTheoryRead<Question>(api.request, api.allowed('teaching.question.read') ? address : null);
  const wp = detail.data?.versionId === row.versionId ? detail.data.teacherWp : null;
  return <AdminDialog open title={`${row.title} · WP`} size="wide" onOpenChange={open => { if (!open) onClose(); }}
    footer={<Button type="button" variant="outline" onClick={onClose}>{returnLabel}</Button>}>
    {detail.error ? <ErrorMessage message={detail.error} retry={detail.retry} />
      : !detail.data ? <ContentActivity label="正在加载 WP" />
      : wp ? <MarkdownWp markdown={wp} /> : <p>此版本未提供 WP。</p>}
  </AdminDialog>;
}
