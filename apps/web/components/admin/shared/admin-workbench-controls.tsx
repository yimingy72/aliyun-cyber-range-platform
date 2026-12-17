import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function AdminWorkbenchControls({ title, views, actions, filters, filtersAtStart = false }: {
  title?: string;
  views?: ReactNode;
  actions?: ReactNode;
  filters?: ReactNode;
  filtersAtStart?: boolean;
}) {
  return (
    <div className="cel-workbench-controls mt-3 mb-2 flex flex-none flex-wrap items-center gap-3">
      {(title || views || (filtersAtStart && filters)) && <div className={cn('cel-workbench-heading flex min-w-0 max-w-full flex-wrap items-center gap-2', filtersAtStart && filters && 'max-sm:w-full')}>
        {title && <h2 className="cel-workbench-list-title">{title}</h2>}
        {views}
        {filtersAtStart && filters}
      </div>}
      {((!filtersAtStart && filters) || actions) && <div className="cel-workbench-tools ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
        {!filtersAtStart && filters}
        {actions}
      </div>}
    </div>
  );
}
