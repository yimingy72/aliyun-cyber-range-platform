import { Button } from '@/components/ui/button';
import type { QuestionCategory } from './content-model';

export function QuestionCategories({ value, onChange, counts }: {
  value: QuestionCategory;
  onChange: (category: QuestionCategory) => void;
  counts?: Record<QuestionCategory, number>;
}) {
  return <div role="group" aria-label="题目分类" data-cel-view-buttons="" className="inline-flex w-fit items-center gap-1">
    {(['theory', 'practical'] as const).map(category =>
      <Button key={category} type="button" size="sm" aria-pressed={value === category}
        variant={value === category ? 'secondary' : 'ghost'} onClick={() => onChange(category)}>
        {category === 'theory' ? '理论题' : '实操题'}{counts && <span className="font-mono tabular-nums">{counts[category]}</span>}
      </Button>)}
  </div>;
}
