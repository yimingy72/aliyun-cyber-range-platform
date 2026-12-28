import { createClientUuid } from '@/lib/client-uuid';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import styles from './content-catalog.module.css';

export type DraftSubquestion = { id: string; prompt: string; points: string; answers: string[] };
export const blankSubquestion = (): DraftSubquestion => ({
  id: createClientUuid(),
  prompt: '',
  points: '10',
  answers: [`flag{${createClientUuid()}}`],
});

export function PracticalSubquestions({
  value,
  onChange,
  readonly,
}: {
  value: DraftSubquestion[];
  onChange: (value: DraftSubquestion[]) => void;
  readonly: boolean;
}) {
  function update(id: string, patch: Partial<DraftSubquestion>) {
    onChange(value.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }
  return (
    <section className={styles.flagEditor} aria-label="Flag 与分值">
      <div className={styles.flagToolbar}>
        <h3>Flag 与分值</h3>
        {!readonly && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={value.length >= 30}
            onClick={() => onChange([...value, blankSubquestion()])}
          >
            <Plus aria-hidden="true" />添加 Flag
          </Button>
        )}
      </div>
      <div className={styles.flagTable}>
        <div className={styles.flagColumns} data-readonly={readonly || undefined} aria-hidden="true">
          <span>小题</span>
          <span>小题说明</span>
          <span>正确答案</span>
          <span className="text-center">分值</span>
          {!readonly && <span />}
        </div>
        {value.map((sub, index) => {
          const label = `Flag ${index + 1}`;
          const answerValue = sub.answers[0] ?? '';
          const multilineAnswer = answerValue.includes('\n');
          return (
            <div key={sub.id} className={styles.flagItem}>
              <div className={styles.flagColumns} data-readonly={readonly || undefined}>
                <label htmlFor={`flag-${sub.id}`} className={styles.flagIndex}>{label}</label>
                <div className={styles.flagPromptCell}>
                  <span className={styles.compactLabel} aria-hidden="true">小题说明</span>
                  <Input
                    id={`flag-prompt-${sub.id}`}
                    aria-label={`${label} 小题说明`}
                    maxLength={500}
                    placeholder={`可选，默认 ${label}`}
                    value={sub.prompt}
                    onChange={(event) => update(sub.id, { prompt: event.target.value })}
                  />
                </div>
                <div className={styles.flagAnswerCell}>
                  <span className={styles.compactLabel} aria-hidden="true">正确答案</span>
                  {multilineAnswer ? (
                    <Textarea
                      id={`flag-${sub.id}`}
                      className="resize-none font-mono"
                      rows={2}
                      required
                      maxLength={2000}
                      value={answerValue}
                      onChange={(event) => update(sub.id, { answers: [event.target.value, ...sub.answers.slice(1)] })}
                    />
                  ) : (
                    <Input
                      id={`flag-${sub.id}`}
                      className="font-mono"
                      required
                      maxLength={2000}
                      value={answerValue}
                      onChange={(event) => update(sub.id, { answers: [event.target.value, ...sub.answers.slice(1)] })}
                    />
                  )}
                </div>
                <div className={styles.flagPointsCell}>
                  <span className={styles.compactLabel} aria-hidden="true">分值</span>
                  <Input
                    id={`flag-points-${sub.id}`}
                    aria-label={`${label} 分数`}
                    required
                    type="number"
                    min=".01"
                    max="10000"
                    step=".01"
                    className="text-center font-mono tabular-nums"
                    value={sub.points}
                    onChange={(event) => update(sub.id, { points: event.target.value })}
                  />
                </div>
                {!readonly && (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className={styles.flagRemoveButton}
                    aria-label={`移除 ${label}`}
                    disabled={value.length === 1}
                    onClick={() => onChange(value.filter((item) => item.id !== sub.id))}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                )}
              </div>
              {sub.answers.length > 1 && (
                <details className={styles.flagEquivalents}>
                  <summary>已有等价答案（{sub.answers.length - 1}）</summary>
                  {sub.answers.slice(1).map((answer, i) => (
                    <pre key={i} className="whitespace-pre-wrap break-all font-mono">
                      {answer}
                    </pre>
                  ))}
                </details>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
