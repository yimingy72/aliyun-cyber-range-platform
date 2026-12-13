import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import styles from './content-catalog.module.css';

export type DraftSubquestion = { id: string; prompt: string; points: string; answers: string[] };
export const blankSubquestion = (): DraftSubquestion => ({
  id: crypto.randomUUID(),
  prompt: '',
  points: '10',
  answers: [`flag{${crypto.randomUUID()}}`],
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
      <div className={styles.flagColumns} aria-hidden="true">
        <span>小题</span><span>正确答案</span><span>分值</span>
      </div>
      {value.map((sub, index) => {
        const label = `Flag ${index + 1}`;
        return (
          <div key={sub.id} className={styles.flagItem}>
            {sub.prompt && sub.prompt !== label && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{sub.prompt}</p>}
            <div className={styles.flagColumns}>
              <div className="text-sm">
                <label htmlFor={`flag-${sub.id}`}>{label}</label> <span className={styles.compactLabel} aria-hidden="true">正确答案</span>
              </div>
              <Textarea
                id={`flag-${sub.id}`}
                className="font-mono"
                rows={1}
                required
                maxLength={2000}
                value={sub.answers[0]}
                onChange={(event) => update(sub.id, { answers: [event.target.value, ...sub.answers.slice(1)] })}
              />
              <span className={styles.compactLabel} aria-hidden="true">分值</span>
              <Input
                id={`flag-points-${sub.id}`}
                aria-label={`${label} 分数`}
                required
                type="number"
                min=".01"
                max="10000"
                step=".01"
                className="text-right font-mono tabular-nums"
                value={sub.points}
                onChange={(event) => update(sub.id, { points: event.target.value })}
              />
              {!readonly && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-8"
                  aria-label={`移除 ${label}`}
                  disabled={value.length === 1}
                  onClick={() => onChange(value.filter((item) => item.id !== sub.id))}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              )}
            </div>
            {sub.answers.length > 1 && (
              <details className="text-sm">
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
    </section>
  );
}
