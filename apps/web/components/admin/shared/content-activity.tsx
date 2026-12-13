'use client';

import { createContext, useContext } from 'react';

export const AdminRouteTitleContext = createContext<string | undefined>(undefined);

export function ContentActivity({ label = '正在加载内容' }: { label?: string }) {
  return <span className="admin-content-activity" data-load-pending="" role="status" aria-busy="true" aria-label={label} />;
}

export function AdminRoutePlaceholder({ label, variant = 'page' }: { label?: string; variant?: 'page' | 'detail' } = {}) {
  const title = useContext(AdminRouteTitleContext);
  const message = label ?? (title ? `正在打开${title}` : '正在打开页面');
  return (
    <div className="admin-route-placeholder" data-variant={variant} data-load-pending="" role="status" aria-busy="true" aria-label={message}>
      <div className="admin-route-skeleton" aria-hidden="true">
        <span /><span /><span /><span />
      </div>
    </div>
  );
}
