'use client';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

const EMPTY_OPTION_VALUE = '__admin-select-empty__';

type AdminSelectOption = {
  label: string;
  value: string;
  disabled?: boolean;
};

type AdminSelectFieldProps = {
  ariaLabel: string;
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly AdminSelectOption[];
  emptyOptionLabel?: string;
  disabled?: boolean;
  className?: string;
};

export function AdminSelectField({
  ariaLabel,
  className,
  disabled = false,
  emptyOptionLabel,
  id,
  onValueChange,
  options,
  value,
}: AdminSelectFieldProps) {
  const selectedValue = value || (emptyOptionLabel ? EMPTY_OPTION_VALUE : undefined);

  return (
    <Select
      disabled={disabled}
      onValueChange={(nextValue) => onValueChange(nextValue === EMPTY_OPTION_VALUE ? '' : nextValue)}
      value={selectedValue}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        className={cn(
          'w-full min-w-0 max-w-full [&_[data-slot=select-value]]:block! [&_[data-slot=select-value]]:truncate [&_[data-slot=select-value]]:min-w-0',
          className,
        )}
        id={id}
      >
        <SelectValue placeholder={emptyOptionLabel ?? '请选择'} />
      </SelectTrigger>
      <SelectContent position="popper">
        {emptyOptionLabel ? <SelectItem title={emptyOptionLabel} value={EMPTY_OPTION_VALUE}>{emptyOptionLabel}</SelectItem> : null}
        {options.map((option) => (
          <SelectItem disabled={option.disabled} key={option.value} title={option.label} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
