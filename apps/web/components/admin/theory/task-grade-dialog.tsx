'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { formatAdminDateTime } from '@/lib/admin-screen';
import type { AdminDataColumn } from '../shared/admin-data-table';
import { AdminDialog } from '../shared/admin-dialog';
import { stateName, type Participant, type TeacherRoundResult } from './assessment-model';
import { TaskStatus } from './assessment-presentation';
import { questionDisplayText } from './content-model';
import { dateLabel, RecordsTable, useTheoryRead, useTheoryRequest } from './workspace';
import styles from './workspace.module.css';

const columns = [
  { id: 'index', label: '题号', width: '9%', minWidth: '4.5rem', priority: 'secondary', align: 'left' },
  { id: 'question', label: '题目', width: '47%', minWidth: '12rem', priority: 'primary' },
  { id: 'score', label: '得分', width: '16%', minWidth: '7rem', priority: 'primary', align: 'left' },
  { id: 'savedAt', label: '提交时间', width: '28%', minWidth: '11rem', priority: 'secondary', align: 'left' },
] satisfies AdminDataColumn[];

function questionRows(round: TeacherRoundResult) {
  const scores = new Map(round.items.map(item => [item.questionId, item.score]));
  const submissions = new Map(round.answers.filter(answer => answer.selectedOptionIds.length || answer.textAnswer)
    .map(answer => [answer.questionId, answer.savedAt]));
  return round.questions.flatMap((question, index) => {
    const title = questionDisplayText({ ...question, prompt: question.stem });
    const entries = question.subquestions?.length
      ? question.subquestions.map((item, offset) => ({
          id: item.id, number: `${index + 1}.${offset + 1}`, points: item.points,
          title, prompt: item.prompt || `Flag ${offset + 1}`,
        }))
      : [{ id: question.id, number: String(index + 1), points: question.points, title, prompt: null }];
    return entries.map(entry => ({ ...entry, score: scores.get(entry.id), savedAt: submissions.get(entry.id) }));
  });
}

export function TaskGradeDialog({ address, participant, attemptId, onClose }: {
  address: string;
  participant: Participant;
  attemptId: string;
  onClose: () => void;
}) {
  const { request } = useTheoryRequest();
  const [selected, setSelected] = useState(attemptId);
  const { data: round, error, retry } = useTheoryRead<TeacherRoundResult>(request, `${address}/results/${encodeURIComponent(selected)}`);
  const showNavigation = participant.usedAttempts > 1 || !!round?.previousAttemptId || !!round?.nextAttemptId;
  return <AdminDialog open size="wide" title={`${participant.username} · 成绩详情`} closeLabel="关闭成绩详情" className={`${styles.taskDialog} ${styles.taskGradeDialog}`}
    returnFocusId={`task-grade-${participant.userId}`} onOpenChange={open => { if (!open) onClose(); }}
    footer={<Button type="button" variant="outline" onClick={onClose}>关闭</Button>}>
    <div className={styles.taskGradeToolbar}>
      <div className={styles.actions} aria-live="polite">
        {round && <>
          <strong>第 {round.number} 轮</strong>
          <TaskStatus state={round.state} />
          {round.score != null
            ? <strong className={styles.number}>{round.score} / {round.totalPoints} 分</strong>
            : round.state !== 'in_progress' && round.state !== 'abandoned' && <span>{stateName(round.scoreStatus)}</span>}
        </>}
      </div>
      {showNavigation && <div className={styles.actions} role="group" aria-label="作答轮次">
        <Button type="button" variant="outline" size="sm" aria-disabled={!round?.previousAttemptId}
          onClick={() => { if (round?.previousAttemptId) setSelected(round.previousAttemptId); }}>上一轮</Button>
        <Button type="button" variant="outline" size="sm" aria-disabled={!round?.nextAttemptId}
          onClick={() => { if (round?.nextAttemptId) setSelected(round.nextAttemptId); }}>下一轮</Button>
      </div>}
    </div>
    <RecordsTable label="逐题成绩" columns={columns} rows={round && questionRows(round)} error={error} retry={retry}
      empty="本轮题目暂不可读取。" id={row => row.id} cell={(row, column) => {
        switch (column) {
          case 'index': return <span className={styles.number}>{row.number}</span>;
          case 'question': return <>
            <span className={styles.compactMeta}>第 {row.number} 题</span>
            <span className={styles.multilineTitle} title={row.title}>{row.title}</span>
            {row.prompt && <span className="block whitespace-normal [overflow-wrap:anywhere]">· {row.prompt}</span>}
            <span className={styles.compactMeta}>{row.savedAt
              ? <time dateTime={row.savedAt} title={formatAdminDateTime(row.savedAt)}>提交于 {dateLabel(row.savedAt)}</time>
              : '本题未提交'}</span>
          </>;
          case 'score': return <span className={`${styles.number} ${styles.score}`}>{row.score === undefined ? '—' : `${row.score} / ${row.points}`}</span>;
          case 'savedAt': return row.savedAt
            ? <time className={styles.number} dateTime={row.savedAt}>{formatAdminDateTime(row.savedAt)}</time>
            : '未提交';
          default: return null;
        }
      }} />
  </AdminDialog>;
}
