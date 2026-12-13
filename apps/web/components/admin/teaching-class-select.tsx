'use client';

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { TeachingClass } from '@/lib/teaching-api';
import { cn } from '@/lib/utils';

export function TeachingClassSelect({ classes, label, value, onValueChange, disabled, placeholder, allLabel, className, showCode = true }: {
  classes: TeachingClass[]; label: string; value: string; onValueChange: (value: string) => void;
  disabled?: boolean; placeholder?: string; allLabel?: string; className?: string; showCode?: boolean;
}) {
  const selected = classes.find(item => item.id === value);
  const nameCounts = new Map<string, number>();
  if (!showCode) for (const item of classes) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
  const display = (item: TeachingClass) => showCode || (nameCounts.get(item.name) ?? 0) > 1 ? `${item.name}（${item.code}）` : item.name;
  return <Select disabled={disabled} value={value} onValueChange={onValueChange}>
    <SelectTrigger aria-label={label} title={selected && display(selected)}
      className={cn('w-full min-w-0 max-w-full [&>[data-slot=select-value]]:block [&>[data-slot=select-value]]:truncate', className)}>
      <SelectValue placeholder={placeholder} />
    </SelectTrigger>
    <SelectContent position="popper" align="start" collisionPadding={12}
      className="max-w-[min(36rem,var(--radix-select-content-available-width))]">
      {allLabel && <SelectItem value="all">{allLabel}</SelectItem>}
      {classes.map(item => <SelectItem key={item.id} value={item.id} className="whitespace-normal wrap-anywhere">{display(item)}</SelectItem>)}
    </SelectContent>
  </Select>;
}
