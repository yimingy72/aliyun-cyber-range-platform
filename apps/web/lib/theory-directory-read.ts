import { apiRequest } from './api-client';
import type { AdminProfile } from './admin-types';

export const directoryCachePrefix = { teaching: 'teaching:directory:', learning: 'learning:directory:' };

export function readTheoryDirectory<T>(base: string, token: string, workspaceId: string | null, path: string, signal?: AbortSignal) {
  return apiRequest<T>(base, token, path, { workspaceId, cache: 'no-store', signal });
}

export function allowedTheoryPermission(profile: AdminProfile | null, workspaceId: string | undefined, permission: string, classId?: string) {
  if (
    !workspaceId ||
    profile?.rbacMode !== 'enforce' ||
    !profile.modules?.includes('teaching') ||
    (!profile.isPlatformManager && profile.cloudWorkspaceId !== workspaceId)
  ) return false;
  const grants = profile.permissionGrants ?? [];
  const matches = (target?: string) =>
    ['module.teaching.access', permission].every((key) =>
      grants.some(
        (grant) =>
          grant.permissions.includes(key) &&
          (grant.scopeType === 'platform' ||
            (grant.scopeType === 'workspace' && grant.scopeId === workspaceId) ||
            (grant.scopeType === 'class' && !!target && grant.scopeId === target)),
      ),
    );
  if (classId) return matches(classId);
  return matches() || (profile.cloudWorkspaceId === workspaceId && grants.some((grant) => grant.scopeType === 'class' && matches(grant.scopeId)));
}
