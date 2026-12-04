'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCloudWorkspace } from '@/components/admin/cloud-workspace-provider';
import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';
import { adminLandingPath } from '@/lib/admin-modules';

export default function Page() {
  const current = useCloudWorkspace();
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const router = useAdminRouter();
  const profile = current?.profile;
  const workspaceId = current?.workspace?.id ?? null;
  const ready = current?.isReady && !current.isSwitching;

  useEffect(() => {
    if (!ready || !profile || window.location.pathname !== pathname) return;
    const { search, hash } = window.location;
    router.replace(adminLandingPath(profile, `${pathname}${search}${hash}`, { workspaceId }));
  }, [pathname, query, profile, ready, router, workspaceId]);

  return <AdminRoutePlaceholder />;
}
