'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import dynamic from 'next/dynamic';
import { useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminDialog } from '../shared/admin-dialog';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { contentApi, kindName, PAPER_QUESTION_LIMIT, questionCategory, questionDisplayText, type Paper, type QuestionCategory, type QuestionRow } from './content-model';
import { QuestionCategories } from './content-library-categories';
import { PaperNameDialog } from './paper-name-dialog';
import type { SelectedQuestion } from './paper-question-picker';
import {
  ErrorMessage, Field, papersPath, RecordsTable, returnPath,
  useTheoryMutation, useTheoryRead, useTheoryRequest,
} from './workspace';
import styles from './paper-editor.module.css';

const PaperQuestionPicker = dynamic(() => import('./paper-question-picker').then(module => module.PaperQuestionPicker));
const QuestionWpPreview = dynamic(() => import('./paper-question-picker').then(module => module.QuestionWpPreview));

type QuestionSummary = Pick<QuestionRow, 'title' | 'stemPreview' | 'type' | 'tags' | 'hasWp'> & { prompt?: string };
type PaperSettings = Pick<Paper, 'title' | 'description'>;
type Picked = {
  questionId: string;
  versionId: string;
  question: QuestionSummary;
  points: string;
  subquestions?: { id: string; prompt: string; points: string }[];
};

const editHeader = <div className={styles.editCell}><span>卷内分值</span><span>操作</span></div>;

function paperQuestionColumns(category: QuestionCategory, writable: boolean): AdminDataColumn[] {
  if (category === 'theory') {
    return writable ? [
      { id: 'position', label: '序号', width: '7%', minWidth: '3.75rem', priority: 'secondary', align: 'left' },
      { id: 'question', label: '题干', width: '41%', minWidth: '11rem', priority: 'primary' },
      { id: 'type', label: '题型', width: '10%', minWidth: '5.5rem', priority: 'secondary' },
      { id: 'tags', label: '标签', width: '18%', minWidth: '8rem', priority: 'secondary' },
      { id: 'actions', label: '卷内分值与操作', width: '24%', minWidth: '13rem', priority: 'primary', header: editHeader },
    ] : [
      { id: 'position', label: '序号', width: '8%', minWidth: '3.75rem', priority: 'secondary', align: 'left' },
      { id: 'question', label: '题干', width: '48%', minWidth: '11rem', priority: 'primary' },
      { id: 'type', label: '题型', width: '11%', minWidth: '5.5rem', priority: 'secondary' },
      { id: 'tags', label: '标签', width: '20%', minWidth: '8rem', priority: 'secondary' },
      { id: 'points', label: '卷内分值', width: '13%', minWidth: '6.5rem', priority: 'primary', align: 'left' },
    ];
  }
  return writable ? [
    { id: 'position', label: '序号', width: '7%', minWidth: '3.75rem', priority: 'secondary', align: 'left' },
    { id: 'question', label: '题目', width: '48%', minWidth: '12rem', priority: 'primary' },
    { id: 'tags', label: '标签', width: '21%', minWidth: '8.5rem', priority: 'secondary' },
    { id: 'actions', label: '卷内分值与操作', width: '24%', minWidth: '13rem', priority: 'primary', header: editHeader },
  ] : [
    { id: 'position', label: '序号', width: '8%', minWidth: '3.75rem', priority: 'secondary', align: 'left' },
    { id: 'question', label: '题目', width: '55%', minWidth: '12rem', priority: 'primary' },
    { id: 'tags', label: '标签', width: '23%', minWidth: '8.5rem', priority: 'secondary' },
    { id: 'points', label: '卷内分值', width: '14%', minWidth: '6.5rem', priority: 'primary', align: 'left' },
  ];
}

export function PaperEditor({ id }: { id: string }) {
  const router = useAdminRouter();
  const api = useTheoryRequest();
  const params = useSearchParams();
  const versionId = id === 'new' ? null : params.get('versionId');
  const versionQuery = versionId ? `?${new URLSearchParams({ versionId })}` : '';
  const item = useTheoryRead<Paper>(
    api.request,
    id === 'new' ? null : `${contentApi}/papers/${encodeURIComponent(id)}${versionQuery}`,
  );
  const back = returnPath(params.get('returnTo'), papersPath);
  const writable = api.canOpen(`${papersPath}/new`);
  if (id === 'new') {
    if (!writable) {
      return <AdminDialog open title="新建试卷" onOpenChange={open => { if (!open) router.push(back); }}>
        <p>当前账号无权创建试卷。</p>
      </AdminDialog>;
    }
    const title = params.get('title')?.trim() ?? '';
    return <NewPaper key={`${api.source}:${title}`} title={title} back={back} />;
  }
  if (!item.data) {
    return <AdminDialog open title="试卷详情" size="wide" className={styles.paperDialog} onOpenChange={open => { if (!open) router.push(back); }}>
      {item.error ? <ErrorMessage message={item.error} retry={item.retry} /> : <ContentActivity label="正在加载试卷" />}
    </AdminDialog>;
  }
  return <PaperForm key={`${api.source}:${id}:${item.data.versionId}`} paper={item.data} back={back}
    writable={writable && item.data.allowedActions.edit} initialTitle={item.data.title} />;
}

function NewPaper({ title, back }: { title: string; back: string }) {
  const router = useAdminRouter();
  const [name, setName] = useState(title.length <= 160 ? title : '');
  if (!name) {
    return <PaperNameDialog onConfirm={value => setName(value.trim())} onCancel={() => router.push(back)} />;
  }
  return <PaperForm back={back} writable initialTitle={name} />;
}

function validPoints(value: string) {
  if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value)) return false;
  const number = Number(value);
  return number >= 0.01 && number <= 10_000;
}

function chosenQuestion(question: SelectedQuestion, previous?: Picked): Picked {
  const previousPoints = new Map(previous?.subquestions?.map(sub => [sub.id, sub.points]));
  const subquestions = question.subquestions?.map(sub => ({ ...sub, points: previousPoints.get(sub.id) ?? String(sub.points) }));
  const points = subquestions?.length
    ? subquestions.reduce((sum, sub) => sum + Math.round(Number(sub.points) * 100), 0) / 100
    : previous && previous.question.type !== 'practical' ? previous.points : question.defaultPoints;
  return { questionId: question.id, versionId: question.versionId, question, points: String(points), subquestions };
}

function PaperForm({ paper, back, initialTitle, writable }: {
  paper?: Paper; back: string; initialTitle: string; writable: boolean;
}) {
  const api = useTheoryRequest();
  const router = useAdminRouter();
  const mutation = useTheoryMutation();
  const [title, setTitle] = useState(initialTitle);
  const [readingId, setReadingId] = useState<string | null>(null);
  const [description, setDescription] = useState(paper?.description ?? '');
  const visibility = paper?.visibility ?? 'private';
  const [picked, setPicked] = useState<Picked[]>(() => paper?.items.map(item => ({
    questionId: item.questionId,
    versionId: item.questionVersionId,
    question: item.question,
    points: String(item.points),
    subquestions: item.question.subquestions?.map(sub => ({ ...sub, points: String(item.subquestionPoints?.[sub.id] ?? sub.points) })),
  })) ?? []);
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<QuestionCategory>(() =>
    paper?.items.length ? questionCategory(paper.items[0].question.type) : 'theory');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState('');
  const addButton = useRef<HTMLButtonElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const snapshotPaperDraft = (nextTitle: string, nextDescription: string, nextPicked: Picked[]) => JSON.stringify({
    title: nextTitle,
    description: nextDescription,
    items: nextPicked.map(item => ({
      questionId: item.questionId,
      versionId: item.versionId,
      points: item.points,
      subquestions: item.subquestions?.map(sub => [sub.id, sub.points]) ?? null,
    })),
  });
  const initialSnapshotRef = useRef<string | null>(null);
  const currentSnapshot = snapshotPaperDraft(title, description, picked);
  if (initialSnapshotRef.current === null) initialSnapshotRef.current = currentSnapshot;
  const savedRef = useRef(false);
  const isDirty = writable && !savedRef.current && (!paper || currentSnapshot !== initialSnapshotRef.current);
  const leave = useUnsavedChanges({ when: () => isDirty, onClose: () => router.push(back), pending: mutation.busy });
  const pointsValid = picked.every(item => item.question.type === 'practical' ? !!item.subquestions?.length && item.subquestions.every(sub => validPoints(sub.points)) : validPoints(item.points));
  const total = pointsValid ? picked.reduce((sum, item) => sum + Math.round(Number(item.points) * 100), 0) / 100 : null;

  function change(next: Picked[]) {
    setPicked(next);
  }
  const visible = picked.filter(item => questionCategory(item.question.type) === category);
  const theoryCount = picked.filter(item => questionCategory(item.question.type) === 'theory').length;
  const counts = { theory: theoryCount, practical: picked.length - theoryCount };
  const categoryPoints = pointsValid ? visible.reduce((sum, item) => sum + Math.round(Number(item.points) * 100), 0) / 100 : null;
  function move(item: Picked, neighbor: Picked) {
    const next = [...picked];
    const index = next.indexOf(item);
    const target = next.indexOf(neighbor);
    [next[index], next[target]] = [next[target], next[index]];
    change(next);
  }
  function closePicker() {
    setOpen(false);
    requestAnimationFrame(() => addButton.current?.focus());
  }
  function closeSettings() {
    setSettingsOpen(false);
    requestAnimationFrame(() => settingsButton.current?.focus());
  }
  function applySettings(value: PaperSettings) {
    if (value.title !== title || value.description !== description) {
      setTitle(value.title);
      setDescription(value.description);
    }
    closeSettings();
  }
  function addQuestions(questions: SelectedQuestion[]) {
    if (questions.length) {
      const byId = new Map(questions.map(question => [question.id, question]));
      const next = picked.map(item => {
        const replacement = byId.get(item.questionId);
        byId.delete(item.questionId);
        return replacement ? chosenQuestion(replacement, item) : item;
      });
      change([...next, ...[...byId.values()].map(question => chosenQuestion(question))].slice(0, PAPER_QUESTION_LIMIT));
      if (questions.every(item => questionCategory(item.type) !== category)) setCategory(questionCategory(questions[0].type));
    }
    closePicker();
  }
  function save() {
    if (!writable || mutation.busy) return;
    if (!title.trim() || !picked.length || !pointsValid) {
      setError('请填写卷名并添加题目。每题分值须为 0.01 至 10000，最多保留两位小数。');
      return;
    }
    setError('');
    void mutation.run(
      () => api.request<Paper>(`${contentApi}/papers${paper ? `/${encodeURIComponent(paper.id)}` : ''}`,
        paper ? 'PATCH' : 'POST', {
          title: title.trim(), description, expectedVersion: paper?.version,
          items: picked.map(item => item.question.type === 'practical' ? {
            questionVersionId: item.versionId,
            subquestionPoints: Object.fromEntries(item.subquestions!.map(sub => [sub.id, Number(sub.points)])),
          } : { questionVersionId: item.versionId, points: Number(item.points) }),
        }),
      saved => {
        savedRef.current = true;
        initialSnapshotRef.current = snapshotPaperDraft(title, description, picked);
        const view = new URL(back, 'https://platform.invalid').searchParams.get('view');
        const fromMine = view === 'mine' || view === 'mine-papers';
        router.push(!paper || (saved.visibility === 'private' && !fromMine) ? `${papersPath}?view=mine-papers` : back);
      },
    );
  }

  const author = paper?.creator.displayName ?? api.profile?.username;
  const reading = picked.find(item => item.questionId === readingId);
  return <AdminDialog open title={title} closeLabel="关闭试卷" size="wide" className={styles.paperDialog}
    pending={mutation.busy} onOpenChange={next => { if (!next) leave.close(); }}
    headerActions={<>
      <div className={styles.paperMetadata} aria-label="试卷摘要">
        {author && <span className={styles.paperAuthor} title={`作者 ${author}`}>作者 {author}</span>}
        <span className={styles.number}>{picked.length} 题 · {total === null ? '分值待修正' : `${total} 分`}</span>
      </div>
      {writable && <>
        <Button ref={settingsButton} type="button" size="sm" variant="outline" disabled={mutation.busy}
          onClick={() => setSettingsOpen(true)}>试卷设置</Button>
        <Button ref={addButton} type="button" size="sm" disabled={mutation.busy}
          onClick={() => setOpen(true)}><Plus aria-hidden="true" />添加题目</Button>
      </>}
    </>}
    footer={<>
      {isDirty && <span className={styles.selectionCount} role="status">有未保存的修改</span>}
      <Button type="button" variant="outline" onClick={leave.close}>返回试卷</Button>
      {writable && <Button type="submit" form="paper-editor" disabled={mutation.busy}>{mutation.busy ? '正在保存…' : '保存试卷'}</Button>}
    </>}>
    <form id="paper-editor" className={styles.editor} noValidate onSubmit={event => { event.preventDefault(); save(); }}>
      {!writable && description && <p className={styles.reading}>{description}</p>}
      <div className={styles.inventory}>
        <QuestionCategories value={category} counts={counts} onChange={setCategory} />
        {counts.theory > 0 && counts.practical > 0 && <span className={styles.number}>
          本组 {categoryPoints === null ? '分值待修正' : `${categoryPoints} 分`}
        </span>}
      </div>
      <ErrorMessage message={error || mutation.error} />
      <RecordsTable label="卷内题目" rows={visible} retry={() => undefined}
        empty={picked.length ? `本卷暂无${category === 'theory' ? '理论题' : '实操题'}。` : '尚未添加题目。'} id={item => item.questionId}
        columns={paperQuestionColumns(category, writable)}
        cell={(item, key) => {
          const index = picked.indexOf(item);
          const visibleIndex = visible.indexOf(item);
          if (key === 'position') return <span className={styles.number}>{index + 1}</span>;
          const name = questionDisplayText(item.question);
          if (key === 'question') return <>
            <span className={styles.compactMeta}>{index + 1} · {kindName(item.question.type)}</span>
            <span className={styles.questionText} title={name}>{name}</span>
            {item.question.tags.length > 0 && <span className={styles.compactMeta}>{item.question.tags.join('、')}</span>}
          </>;
          if (key === 'type') return kindName(item.question.type);
          if (key === 'tags') return <AdminDataTableText>{item.question.tags.join('、') || '—'}</AdminDataTableText>;
          const points = item.subquestions?.length
            ? <Button type="button" id={`paper-item-${item.questionId}`} size="sm" variant="ghost"
              className={styles.number} aria-label={`${name}小题分值`} aria-haspopup="dialog" disabled={mutation.busy} onClick={() => setReadingId(item.questionId)}>
              {item.points}{writable && <Pencil aria-hidden="true" />}
            </Button>
            : writable && item.question.type !== 'practical' ? <Input aria-label={`${name}分值`} className={styles.points}
              disabled={mutation.busy} type="number" min=".01" max="10000" step=".01"
              value={item.points} aria-invalid={!validPoints(item.points)}
              onChange={event => change(picked.map(entry => entry === item ? { ...entry, points: event.target.value } : entry))} />
              : <span className={styles.number}>{item.points}</span>;
          if (!writable) return points;
          return <div className={styles.editCell}>{points}<div className={styles.rowActions}>
            <Button type="button" size="icon-sm" variant="outline" disabled={mutation.busy || !visibleIndex} onClick={() => move(item, visible[visibleIndex - 1])} aria-label="上移" title="上移"><ArrowUp aria-hidden="true" /></Button>
            <Button type="button" size="icon-sm" variant="outline" disabled={mutation.busy || visibleIndex === visible.length - 1} onClick={() => move(item, visible[visibleIndex + 1])} aria-label="下移" title="下移"><ArrowDown aria-hidden="true" /></Button>
            <Button type="button" size="icon-sm" variant="ghost" disabled={mutation.busy} aria-label="移除" title="移除"
              onClick={() => change(picked.filter(entry => entry !== item))}><Trash2 aria-hidden="true" /></Button>
          </div></div>;
        }}
      />
    </form>
    {settingsOpen && writable && <PaperSettingsDialog values={{ title, description }} onClose={closeSettings} onApply={applySettings} />}
    {open && writable && <PaperQuestionPicker existing={new Map(picked.map(item => [item.questionId, item.versionId]))}
      initialCategory={category} visibility={visibility} onCancel={closePicker} onConfirm={addQuestions} />}
    {reading && <PaperItemDialog key={reading.questionId} item={reading} onClose={() => setReadingId(null)}
      onApply={writable && reading.subquestions?.length ? subquestions => {
        const sum = subquestions.reduce((value, entry) => value + Math.round(Number(entry.points) * 100), 0) / 100;
        change(picked.map(entry => entry === reading ? { ...entry, subquestions, points: String(sum) } : entry));
        setReadingId(null);
      } : undefined} />}
    {leave.confirmation}
  </AdminDialog>;
}

function PaperItemDialog({ item, onClose, onApply }: {
  item: Picked;
  onClose: () => void;
  onApply?: (subquestions: NonNullable<Picked['subquestions']>) => void;
}) {
  const api = useTheoryRequest();
  const [scores, setScores] = useState(item.subquestions ?? []);
  const [showWp, setShowWp] = useState(false);
  const wpButton = useRef<HTMLButtonElement>(null);
  return <AdminDialog open title={`${item.question.title} · 小题分值`} className={styles.readingDialog} returnFocusId={`paper-item-${item.questionId}`}
    onOpenChange={open => { if (!open) onClose(); }}
    headerActions={<>
      <span className={styles.readingMeta}>{kindName(item.question.type)} · {item.points} 分</span>
      {item.question.hasWp && api.allowed('teaching.question.read') && <Button ref={wpButton} type="button" size="sm" variant="outline"
        aria-label={`查看${item.question.title}的 WP`} onClick={() => setShowWp(true)}>查看 WP</Button>}
    </>}
    footer={<>
      <Button type="button" variant="outline" onClick={onClose}>{onApply ? '取消' : '返回卷面'}</Button>
      {onApply && <Button type="button" disabled={scores.some(sub => !validPoints(sub.points))} onClick={() => {
        const unchanged = JSON.stringify(scores.map(sub => [sub.id, sub.points])) === JSON.stringify((item.subquestions ?? []).map(sub => [sub.id, sub.points]));
        if (unchanged) onClose();
        else onApply(scores);
      }}>应用分值</Button>}
    </>}>
    {scores.length > 0 && <section className={styles.scoreEditor} aria-label="实操小题分值">
      {scores.map((sub, index) => <div key={sub.id}>
        <span id={`subquestion-prompt-${index}`}>{sub.prompt || `Flag ${index + 1}`}</span>
        {onApply ? <Input type="number" className={styles.points} min=".01" max="10000" step=".01" value={sub.points}
          aria-label={`${item.question.title}小题 ${index + 1} 分值`} aria-describedby={`subquestion-prompt-${index}`} aria-invalid={!validPoints(sub.points)}
          onChange={event => setScores(previous => previous.map(entry => entry.id === sub.id ? { ...entry, points: event.target.value } : entry))} />
          : <span className={styles.number}>{sub.points} 分</span>}
      </div>)}
    </section>}
    {showWp && <QuestionWpPreview row={{ id: item.questionId, versionId: item.versionId, title: item.question.title }}
      returnLabel="返回试卷" onClose={() => {
        setShowWp(false);
        requestAnimationFrame(() => wpButton.current?.focus());
      }} />}
  </AdminDialog>;
}

function PaperSettingsDialog({ values, onClose, onApply }: {
  values: PaperSettings;
  onClose: () => void;
  onApply: (values: PaperSettings) => void;
}) {
  const [settings, setSettings] = useState(values);
  const titleInput = useRef<HTMLInputElement>(null);
  const title = settings.title.trim();
  return <AdminDialog open title="试卷设置" size="standard" initialFocusRef={titleInput}
    onOpenChange={open => { if (!open) onClose(); }}
    footer={<>
      <Button type="button" variant="outline" onClick={onClose}>取消</Button>
      <Button type="submit" form="paper-settings" disabled={!title}>应用设置</Button>
    </>}>
    <form id="paper-settings" className={styles.settings} onSubmit={event => {
      event.preventDefault();
      if (title) onApply({ ...settings, title });
    }}>
      <Field label="试卷名称"><Input ref={titleInput} value={settings.title} maxLength={160}
        onChange={event => setSettings({ ...settings, title: event.target.value })} /></Field>
      <Field label="试卷说明"><Textarea value={settings.description} maxLength={4000}
        onChange={event => setSettings({ ...settings, description: event.target.value })} /></Field>
    </form>
  </AdminDialog>;
}
