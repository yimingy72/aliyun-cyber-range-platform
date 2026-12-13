'use client';

import type { ReactNode } from 'react';

type OverviewMetric = {
  label: string;
  value?: number | null;
  tone?: 'green' | 'blue' | 'red';
  onClick?: () => void;
  pressed?: boolean;
};

interface AdminPageHeaderProps {
  title: string;
  titleId?: string;
  description?: string;
  filters?: ReactNode;
  action?: ReactNode;
  overview?: {
    label?: string;
    listTitle?: string;
    minimumDigits?: 1 | 2;
    metrics: readonly OverviewMetric[];
  };
}

export function AdminPageHeader({ title, titleId, description, filters, action, overview }: AdminPageHeaderProps) {
  const metrics = overview?.metrics;
  const hasMetrics = Boolean(metrics?.length);
  return (
    <>
      <header data-slot="admin-page-header">
        <div className="admin-page-header-copy">
          <h1 id={titleId} className="font-heading">{title}</h1>
          {description?.trim() && <p>{description}</p>}
        </div>
        {(hasMetrics || filters) && (
          <div className="admin-page-header-tools" role="group" aria-label={overview?.label ?? `${title}${hasMetrics ? '概览' : '筛选'}`}>
            {metrics?.map(({ label, value, tone, onClick, pressed }) => {
              const count = value == null ? '—' : String(value).padStart(overview?.minimumDigits ?? 2, '0');
              const content = <>{label}<strong>{count}</strong></>;
              return onClick ? (
                <button className="admin-page-header-metric" data-tone={tone} key={label} type="button"
                  aria-pressed={pressed} onClick={onClick}>{content}</button>
              ) : (
                <span className="admin-page-header-metric" data-tone={tone} key={label}>{content}</span>
              );
            })}
            {filters}
          </div>
        )}
        {action && (
          <div className="flex flex-wrap items-center gap-2 sm:justify-end" data-slot="admin-page-header-actions">
            {action}
          </div>
        )}
      </header>
      {overview?.listTitle && <h2 className="cel-workbench-list-title">{overview.listTitle}</h2>}
    </>
  );
}
