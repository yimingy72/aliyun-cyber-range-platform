'use client';

import type { ComponentProps, ReactNode, RefObject } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { AdminSelectField } from './admin-select-field';

export function AdminTextField({
  id,
  label,
  value,
  onChange,
  compact = false,
  className,
  inputRef,
  ...inputProps
}: Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'ref'> & {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  compact?: boolean;
  className?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  return (
    <div className={cn('grid min-w-0', compact ? 'gap-1' : 'gap-1.5', className)}>
      <Label htmlFor={id} className={compact ? 'text-xs' : undefined}>{label}</Label>
      <Input
        ref={inputRef}
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...inputProps}
      />
    </div>
  );
}

export function LabeledSelectField({
  id,
  label,
  compact = false,
  className,
  ...selectProps
}: ComponentProps<typeof AdminSelectField> & {
  id: string;
  label: string;
  compact?: boolean;
  className?: string;
  selectClassName?: string;
}) {
  const { selectClassName, ...rest } = selectProps;
  return (
    <div className={cn('grid min-w-0', compact ? 'gap-1' : 'gap-1.5', className)}>
      <Label htmlFor={id} className={compact ? 'text-xs' : undefined}>{label}</Label>
      <AdminSelectField id={id} className={selectClassName} {...rest} />
    </div>
  );
}

export function CopyActionButton({
  copied,
  label,
  copiedLabel = '已复制',
  onClick,
  variant = 'outline',
  size = 'sm',
  className,
  ariaLabel,
}: {
  copied: boolean;
  label: ReactNode;
  copiedLabel?: ReactNode;
  onClick: () => void;
  variant?: ComponentProps<typeof Button>['variant'];
  size?: ComponentProps<typeof Button>['size'];
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <Button type="button" size={size} variant={variant} className={className} aria-label={ariaLabel} onClick={onClick}>
      {copied ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
      {copied ? copiedLabel : label}
    </Button>
  );
}
