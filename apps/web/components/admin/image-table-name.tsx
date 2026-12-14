import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { AdminDataColumn } from './shared/admin-data-table';

export const imageNameColumn: AdminDataColumn = { id: 'name', label: '镜像名', priority: 'primary', width: 'auto', minWidth: '7rem' };
export const imageTypeColumn: AdminDataColumn = { id: 'type', label: '镜像类型', priority: 'secondary', width: '5.5rem' };
export const imageIdColumn: AdminDataColumn = { id: 'imageId', label: '镜像 ID', priority: 'secondary', width: 'clamp(14rem, 25cqw - 3rem, 18.5rem)' };

export function ImageTableName({ name, summary, details, children }: {
  name: string;
  summary?: string;
  details: Record<string, string>;
  children?: ReactNode;
}) {
  return <>
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`查看镜像详情 ${name}`} title={name}
          className="block max-w-full cursor-pointer truncate text-left no-underline underline-offset-4 hover:underline focus-visible:underline">
          {name}
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label="镜像详情" className="w-80 space-y-3 break-all">
        <strong className="block">{name}</strong>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {Object.entries(details).map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {children}
      </PopoverContent>
    </Popover>
    {summary && <span className="block truncate text-xs font-normal text-muted-foreground">{summary}</span>}
  </>;
}
