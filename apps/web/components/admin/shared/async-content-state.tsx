'use client';

import { type ReactNode } from 'react';
import { Inbox, type LucideIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { AdminNotice } from './admin-notice';

interface AsyncContentStateProps {
  title: string;
  description?: string;
  variant: 'empty' | 'error';
  action?: ReactNode;
  icon?: LucideIcon;
  onRetry?: () => void;
}

export function AsyncContentState({ title, description, variant, action, icon: Icon = Inbox, onRetry }: AsyncContentStateProps) {
  if (variant === 'error') {
    return <AdminNotice
      className="w-full"
      tone="error"
      actions={action || onRetry ? <>{action}{onRetry ? <Button onClick={onRetry} type="button" size="sm" variant="outline">重试加载</Button> : null}</> : null}
    >
      <h2 className="font-heading font-semibold">{title}</h2>
      <p className="mt-1">{description}</p>
    </AdminNotice>;
  }
  return (
    <section className="admin-list-empty" data-slot="async-content-state" data-variant="empty">
      <h2><Icon aria-hidden="true" />{title}</h2>
      {description && <p>{description}</p>}
      {action && <div className="flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </section>
  );
}
