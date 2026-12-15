'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { Button } from '@/components/ui/button';
import { AdminDialog } from '../shared/admin-dialog';
import type { Attempt } from './assessment-model';
import { contentApi, kindName, questionDisplayText } from './content-model';
import { ErrorMessage, useTheoryRead, useTheoryRequest } from './workspace';
import styles from './workspace.module.css';

type TaskPaper = { title: string; totalPoints: number; questions: Attempt['questions'] };

export function TaskPaperDialog({ taskId, title, onClose }: { taskId: string; title: string; onClose: () => void }) {
  const { request } = useTheoryRequest();
  const paper = useTheoryRead<TaskPaper>(request, `${contentApi}/tasks/${encodeURIComponent(taskId)}/paper`);
  return <AdminDialog open size="wide" title={paper.data?.title ?? title} closeLabel="关闭卷面" className={`${styles.taskDialog} ${styles.taskPaperPreviewDialog}`}
    headerActions={paper.data && <span className={styles.number}>{paper.data.questions.length} 题 · {paper.data.totalPoints} 分</span>}
    returnFocusId="task-paper-title" onOpenChange={open => { if (!open) onClose(); }}
    footer={<Button variant="outline" onClick={onClose}>关闭</Button>}>
    {!paper.data && !paper.error && <ContentActivity label="正在加载卷面" />}
    <ErrorMessage message={paper.error} retry={paper.retry} />
    {paper.data && <ol className={styles.taskPaperPreview}>
      {paper.data.questions.map((question, index) => <li key={question.id}>
        <span className={styles.number} aria-hidden="true">{index + 1}</span>
        <div>
          <h3>{questionDisplayText({ ...question, prompt: question.stem })}</h3>
          {question.type === 'practical' && <p className={styles.stem}>{question.stem}</p>}
          {question.options.length > 0 && <ol>
            {question.options.map(option => <li key={option.id} className="whitespace-pre-wrap break-words">{option.text}</li>)}
          </ol>}
          {question.subquestions?.map(sub => <p key={sub.id}>{sub.prompt} · {sub.points} 分</p>)}
          {!!question.attachments?.length && <p>附件　{question.attachments.map(file => file.name).join('、')}</p>}
        </div>
        <span className={styles.readingMeta}>{kindName(question.type)} · {question.points} 分</span>
      </li>)}
    </ol>}
  </AdminDialog>;
}
