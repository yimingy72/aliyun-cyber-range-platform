import { createAdminHeaders, readJson } from './admin-api';
import type { AdminProfile } from './admin-types';

export const directoryCachePrefix = { teaching: 'teaching:directory:', learning: 'learning:directory:' };

export async function readTheoryDirectory<T>(base: string, token: string, workspaceId: string | null, path: string, signal?: AbortSignal) {
  const response = await fetch(`${base}${path}`, { headers: createAdminHeaders(token, workspaceId), cache: 'no-store', signal });
  return response.status === 204 ? undefined as T : readJson<T>(response);
}

export function allowedTheoryPermission(profile: AdminProfile | null, workspaceId: string | undefined, permission: string, classId?: string) {
  if (
    !workspaceId ||
    profile?.rbacMode !== 'enforce' ||
    !profile.modules?.includes('teaching') ||
    (!profile.isPlatformManager && profile.cloudWorkspaceId !== workspaceId)
  )
    return false;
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
  return (
    matches() ||
    (profile.cloudWorkspaceId === workspaceId &&
      grants.some((grant) => grant.scopeType === 'class' && matches(grant.scopeId)))
  );
}
