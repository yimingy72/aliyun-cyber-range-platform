'use client';

import type * as React from 'react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AdminNotice } from './shared/admin-notice';
import { localDateTime } from './teaching-display';

const RANDOM_GROUPS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%&*-_'] as const;

function randomIndex(max: number): number {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('当前浏览器环境不支持安全随机数生成，无法自动生成密码。');
  }
  const limit = Math.floor(0x100000000 / max) * max;
  const buffer = new Uint32Array(1);
  let value = 0;
  do { crypto.getRandomValues(buffer); value = buffer[0]!; } while (value >= limit);
  return value % max;
}

export function generateRandomPassword(length = 16): string {
  const targetLength = Math.max(12, Math.min(64, Math.floor(length)));
  const all = RANDOM_GROUPS.join('');
  const chars = RANDOM_GROUPS.map(group => group[randomIndex(group.length)]!);
  while (chars.length < targetLength) chars.push(all[randomIndex(all.length)]!);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

export function validateCustomPassword(value: string): string | null {
  if (!value) return null;
  if (value.trim().length === 0) return '密码不能仅包含空白字符。';
  if (/[\x00-\x1F\x7F]/.test(value)) return '密码不能包含控制字符（如换行或制表符），请重新输入。';
  if (value.length > 256) return '密码不能超过 256 位。';
  if (/[\uD800-\uDFFF]/u.test(value)) return '密码包含无效的 Unicode 字符，请重新输入。';
  return null;
}

export function PasswordResetInputField({
  id, label = '新密码', ariaLabel, value, onChange, disabled = false, error, hint, inputRef,
}: {
  id: string; label?: string; ariaLabel?: string; value: string; onChange: (next: string) => void;
  disabled?: boolean; error?: string | null; hint?: string | null; inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-sm font-medium text-foreground">{label}</Label>
      <div data-password-control-row="" className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        <Input id={id} ref={inputRef} aria-label={ariaLabel} aria-invalid={Boolean(error) || undefined}
          className="min-w-[11rem] flex-1 font-mono max-sm:w-full max-sm:basis-full"
          type={visible ? 'text' : 'password'} autoComplete="new-password" maxLength={256}
          placeholder="留空自动随机生成，或输入自定义密码" disabled={disabled} value={value}
          onChange={e => onChange(e.currentTarget.value)} />
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="outline" disabled={disabled} aria-pressed={visible} onClick={() => setVisible(v => !v)}>
            {visible ? '隐藏' : '显示'}
          </Button>
          <Button type="button" variant="outline" disabled={disabled} onClick={() => { onChange(generateRandomPassword()); setVisible(true); }}>
            随机生成
          </Button>
        </div>
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function PasswordResetSuccessHeader({ timestamp, label = '密码已重置' }: { timestamp?: string | null; label?: string }) {
  const formatted = timestamp ? localDateTime(timestamp) : '';
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="admin-pill admin-pill-success">{label}</span>
      {formatted ? <time dateTime={timestamp ?? undefined} className="shrink-0 font-mono text-xs leading-5 text-muted-foreground tabular-nums">{formatted}</time> : null}
    </div>
  );
}

export function PasswordResetPendingState({ label = '正在同步新密码…', busy = false, onRefresh }: { label?: string; busy?: boolean; onRefresh?: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-1">
      <div className="flex min-w-0 items-center gap-2 text-sm text-foreground" role="status">
        <span className="size-2 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden="true" />
        <span>{label}</span>
      </div>
      {onRefresh ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRefresh}>{busy ? '刷新中…' : '刷新状态'}</Button> : null}
    </div>
  );
}

export function PasswordResetFailureState({ message, operationId, actions }: { message: string; operationId?: string | null; actions?: React.ReactNode }) {
  return (
    <div className="grid gap-3">
      <AdminNotice tone="error">{message}</AdminNotice>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      {operationId ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">操作编号</summary>
          <p className="mt-1 break-all font-mono">{operationId}</p>
        </details>
      ) : null}
    </div>
  );
}
