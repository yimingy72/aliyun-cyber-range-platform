import { useCallback } from 'react';
import { fetchTeachingClasses, type TeachingListScope } from '@/lib/teaching-api';
import { useAdminData } from './use-admin-data';

export const teachingClassCatalogKey = 'teaching:class-catalog';

export function useTeachingClassCatalog(workspaceId: string | undefined, scope: TeachingListScope, enabled: boolean, revalidateOnMount = true) {
  const loader = useCallback((base: string, token: string, signal: AbortSignal) =>
    fetchTeachingClasses(base, token, { workspaceId: scope === 'all' ? null : workspaceId, scope, signal }), [workspaceId, scope]);
  // The cache provider is scoped to the verified account and workspace. Import and account changes still recheck the target on the API.
  return useAdminData(loader, enabled, scope === 'current' ? teachingClassCatalogKey : undefined, { revalidateOnMount });
}
