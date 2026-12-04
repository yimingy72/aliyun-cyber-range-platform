'use client';

import { type MouseEvent, type ReactNode, useLayoutEffect, useRef } from 'react';

import { cn } from '@/lib/utils';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';

type AdminPaginatedListProps = {
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  scrollKey?: string;
  rowsReady?: boolean;
};

export function AdminPaginatedList({ children, className, footer, scrollKey, rowsReady }: AdminPaginatedListProps) {
  const body = useRef<HTMLDivElement>(null);
  const position = useAdminScreenCache()?.listReturnPosition;
  useLayoutEffect(() => {
    const saved = position?.current;
    if (!position || !saved || saved.key !== scrollKey || !rowsReady || !body.current) return;
    body.current.scrollTop = saved.top;
    body.current.scrollLeft = saved.left;
    position.current = null;
  }, [position, scrollKey, rowsReady]);

  function rememberPosition(event: MouseEvent<HTMLDivElement>) {
    if (!position || !scrollKey || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || link.origin !== window.location.origin || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    position.current = { key: scrollKey, top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft };
  }
  return (
    <div className={cn('admin-paginated-list', className)}>
      <div aria-label="列表内容，可滚动" className="admin-paginated-list-body admin-table-scroll" role="region" tabIndex={0}
        ref={body} onClickCapture={scrollKey ? rememberPosition : undefined}>{children}</div>
      {footer ? <div className="admin-paginated-list-footer">{footer}</div> : null}
    </div>
  );
}
