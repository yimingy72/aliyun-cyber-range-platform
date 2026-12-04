'use client';

import { useCloudWorkspace } from './cloud-workspace-provider';
import { useAdminSession } from './use-admin-session';

export function usePlatformManagement() {
  const session = useAdminSession();
  const workspace = useCloudWorkspace();
  const profile = workspace?.profile ?? null;
  const ready = workspace?.isReady === true;
  const isPlatformAdmin = ready && profile?.id === session.profile?.id && profile?.isPlatformManager === true;
  const writable = isPlatformAdmin && profile?.rbacMode === 'enforce';
  return { session, profile, ready, isPlatformAdmin, writable, refreshAccess: workspace?.retry,
    source: JSON.stringify([session.profile?.id, profile?.rbacMode, profile?.isPlatformManager, ready]) };
}
