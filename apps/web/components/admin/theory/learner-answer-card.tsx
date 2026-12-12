'use client';

import { memo, useEffect, useMemo, useRef } from 'react';
import { Bookmark, Check, CircleDot, Pencil, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { kinds } from './content-model';
import type { Attempt } from './assessment-model';
import styles from './learner-answer-room.module.css';

export type AnswerProgress = {
  entry: Attempt['questions'][number];
  index: number;
  count: number;
  complete: boolean;
  dirty: boolean;
};

export const LearnerAnswerCard = memo(function LearnerAnswerCard({ id, progress, active, marked, open, onOpenQuestion, onClose }: {
  id: string;
  progress: AnswerProgress[];
  active: number;
  marked: Set<string>;
  open: boolean;
  onOpenQuestion: (index: number) => void;
  onClose: () => void;
}) {
  const navigation = useRef<HTMLElement>(null);
  const groups = useMemo(() => [...kinds, ['practical', '实操题'] as const]
    .map(([type, name]) => ({ type, name, questions: progress.filter(({ entry }) => entry.type === type) }))
    .filter(group => group.questions.length > 0), [progress]);
  useEffect(() => {
    const container = navigation.current;
    const current = container?.querySelector<HTMLButtonElement>('[aria-current]');
    if (!container || !current) return;
    const bounds = container.getBoundingClientRect();
    const button = current.getBoundingClientRect();
    if (button.top < bounds.top) container.scrollTop += button.top - bounds.top - 4;
    else if (button.bottom > bounds.bottom) container.scrollTop += button.bottom - bounds.bottom + 4;
    if (open) {
      container.closest('aside')?.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
      current.focus({ preventScroll: true });
    }
  }, [active, open]);
  return <aside id={id} className={styles.answerCard} data-open={open || undefined} aria-label="答题卡">
    <div className={styles.cardHeading}>
      <span>答题卡</span>
      <Button className={styles.cardClose} size="icon-sm" variant="ghost" aria-label="收起答题卡" onClick={onClose}><X aria-hidden="true" /></Button>
    </div>
    <nav ref={navigation} className={styles.cardGroups} aria-label="题号">
      {groups.map(({ type, name, questions }) => <section key={type} aria-label={name}>
        {groups.length > 1 && <h3>{name}</h3>}
        <div className={styles.cardKeys}>{questions.map(({ entry, index, complete, count, dirty }) => {
          const status = complete ? '已提交' : count ? '部分已提交' : '未提交';
          const description = [status, dirty && '有未提交修改', marked.has(entry.id) && '已标记回看'].filter(Boolean).join('，');
          return <button type="button" key={entry.id} aria-current={index === active ? 'step' : undefined} title={description}
            data-progress={complete ? 'complete' : count ? 'partial' : 'empty'}
            aria-label={`第 ${index + 1} 题，${description}`} onClick={() => onOpenQuestion(index)}>
            {index + 1}
            {complete ? <Check className={styles.cardMark} aria-hidden="true" />
              : count ? <CircleDot className={styles.cardMark} aria-hidden="true" /> : null}
            {dirty && <Pencil className={styles.cardEdit} aria-hidden="true" />}
            {marked.has(entry.id) && <Bookmark className={styles.cardBookmark} aria-hidden="true" />}
          </button>;
        })}</div>
      </section>)}
    </nav>
    <footer className={styles.cardLegend} aria-label="题号状态说明">
      <span><Check aria-hidden="true" />已提交</span>
      {groups.some(group => group.type === 'practical') && <span><CircleDot aria-hidden="true" />部分提交</span>}
      <span><Pencil aria-hidden="true" />未提交修改</span>
      <span><Bookmark aria-hidden="true" />回看 {marked.size} 题</span>
    </footer>
  </aside>;
});
