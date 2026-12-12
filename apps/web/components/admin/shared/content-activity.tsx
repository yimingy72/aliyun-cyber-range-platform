'use client';

import { createContext, useContext } from 'react';

export const AdminRouteTitleContext = createContext<string | undefined>(undefined);

export function ContentActivity({ label = '正在加载内容' }: { label?: string }) {
  return <span className="admin-content-activity" data-load-pending="" role="status" aria-busy="true" aria-label={label} />;
}

export function AdminRoutePlaceholder({ label }: { label?: string } = {}) {
  const title = useContext(AdminRouteTitleContext);
  const message = label ?? (title ? `正在打开${title}` : '正在打开页面');
  return <div className="admin-route-placeholder" data-load-pending="" role="status" aria-busy="true" aria-label={message}>{message}</div>;
}
