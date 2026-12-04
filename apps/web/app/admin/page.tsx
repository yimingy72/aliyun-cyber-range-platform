"use client";

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { useEffect } from 'react';
import { useAdminSession } from '@/components/admin/use-admin-session';
import { useCloudWorkspace } from '@/components/admin/cloud-workspace-provider';
import { adminLandingPath } from '@/lib/admin-modules';
import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';

export default function AdminRootPage() {
  const session = useAdminSession();
  const workspace = useCloudWorkspace();
  const router = useAdminRouter();
  const profile = workspace?.profile ?? session.profile;
  const workspaceId = workspace ? workspace.workspace?.id ?? null : undefined;
  const scopeReady = !workspace || workspace.isReady;
  useEffect(() => {
    if (!session.isReady || !session.token || !scopeReady) return;
    const returnTo = new URLSearchParams(window.location.search).get('returnTo');
    router.replace(adminLandingPath(profile, returnTo, { workspaceId }));
  }, [router, session.isReady, session.token, profile, scopeReady, workspaceId]);
  return <AdminRoutePlaceholder />;
}
