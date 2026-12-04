import { fetchRangeInstances } from '@/lib/admin-api';
import { canAccessAdminPath, canUseRangePermission } from '@/lib/admin-modules';
import type { AdminProfile } from '@/lib/admin-types';
import type { AdminScreenCacheContextValue } from '@/lib/admin-screen-cache';
import { rangeListPermissionSuffix } from '@/lib/instance-list-source';
import { accountDirectoryPrefix, readAccountDirectory } from '@/lib/platform-account-directory';
import { allowedTheoryPermission, directoryCachePrefix, readTheoryDirectory } from '@/lib/theory-directory-read';
import { fetchWorkbenchInstances, fetchPersonalWorkbenchInstances } from '@/lib/workbench-api';
import { savedAdminPageSize } from './admin-pagination';
import { contentApi } from './theory/content-model';
import { learningApi } from './theory/assessment-model';

// Only default, read-only directories have a shared snapshot. Dialogs, filtered
// views, credentials, answers and row actions always use their own requests.
export async function preloadDirectory(pathname: string, cache: AdminScreenCacheContextValue, base: string,
  token: string, profile: AdminProfile, workspaceId: string | undefined) {
  const context = { workspaceId };
  const load = <T,>(key: string, read: () => Promise<T>) => cache.load(base, token, key, read);
  if (pathname === '/admin/workbench/accounts' && profile.isPlatformManager) {
    const pageSize = savedAdminPageSize();
    return load(`${accountDirectoryPrefix}${pageSize}`, () => readAccountDirectory(base, token,
      { view: 'platform', roleKey: '', search: '', status: '', page: 1, pageSize, workspaceId }));
  }
  if (pathname === '/admin/workbench' && workspaceId &&
    (canAccessAdminPath(profile, '/admin/instances', context) || canAccessAdminPath(profile, '/admin/ranges', context))) {
    if (profile.isPlatformManager) return load('workbench:managed-instances:1', async () => ({
      ...await fetchWorkbenchInstances(base, token, workspaceId, 1, new AbortController().signal), requestedPage: 1,
    }));
    return load('workbench:personal-instances:running', async () => ({
      ...await fetchPersonalWorkbenchInstances(base, token, workspaceId, 'running', new AbortController().signal), view: 'running',
    }));
  }
  if (pathname === '/admin/ranges' && workspaceId && canUseRangePermission(profile, 'range.orchestration.read', context)) {
    const all = profile.rbacMode === 'enforce' && (profile.isPlatformManager || canUseRangePermission(profile, 'range.orchestration.read_all', context));
    return load(`range-instances:active${all ? ':all' : ''}${rangeListPermissionSuffix(profile, workspaceId)}`, async () => ({
      instances: await fetchRangeInstances(base, token, { view: 'active', ...(all ? { owner: 'all' } : {}) }), jobs: [],
    }));
  }
  const learning = pathname === '/admin/assessment' || pathname === '/admin/assessment/practice';
  if (learning ? !profile.learnerLogin?.classId : pathname !== '/admin/teaching/tasks' || !workspaceId) return;
  // Grade-only teachers use a different endpoint and never warm the task directory.
  if (!learning && !allowedTheoryPermission(profile, workspaceId, 'teaching.task.read')) return;
  const path = learning ? `${learningApi}/tasks?page=1&pageSize=20${pathname.endsWith('/practice') ? '&kind=practice' : ''}`
    : `${contentApi}/tasks?page=1&pageSize=20&search=`;
  return load(`${directoryCachePrefix[learning ? 'learning' : 'teaching']}${path}`, async () => ({
    path, rows: await readTheoryDirectory(base, token, learning ? null : workspaceId!, path),
  }));
}
