import type { ReactNode } from 'react';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';

import { AdminNavigationBoundary } from '../../components/admin/use-unsaved-changes';
import { AdminWorkspaceShell } from '../../components/admin/admin-workspace-shell';

export default function AdminLayout({ children }: { children: ReactNode }) {
  const apiBase = resolveAdminApiBaseUrl();
  const origin = /^https?:\/\//i.test(apiBase) && URL.canParse(apiBase) ? new URL(apiBase).origin : null;
  return <>
    {origin && <link rel="preconnect" href={origin} crossOrigin="anonymous" />}
    <AdminNavigationBoundary><AdminWorkspaceShell>{children}</AdminWorkspaceShell></AdminNavigationBoundary>
  </>;
}
