import type { AdminProfile, InstanceSourceFilter, RangeInstance } from './admin-types';

export function rangeListPermissionSuffix(profile: AdminProfile | null, workspaceId?: string) {
  return `:permissions:${JSON.stringify([profile?.rbacMode, profile?.modules, profile?.permissionGrants,
    profile?.cloudWorkspaceId, profile?.isPlatformManager, workspaceId])}`;
}

export function readInstanceSource(value: string | null): InstanceSourceFilter {
  return value === 'private' || value === 'class' ? value : 'all';
}

export function teachingContextLabel(instance: RangeInstance) {
  if (instance.source !== 'class') return '';
  const context = instance.teachingContext;
  const labels = [context?.className, context?.username, context?.taskName, context?.questionName].filter(Boolean);
  return labels.length ? labels.join(' · ') : '班级实例';
}

export function rangeListReturnHref(params: Pick<URLSearchParams, 'get'>, workbenchReturn?: string | null) {
  const source = readInstanceSource(params.get('source'));
  const filters = new URLSearchParams();
  if (source !== 'all') filters.set('source', source);
  const owner = params.get('owner');
  if (owner === 'all' || owner === 'mine') filters.set('owner', owner);
  if (params.get('view') === 'history') filters.set('view', 'history');
  if (params.get('creator') === 'me') filters.set('creator', 'me');
  const instanceId = params.get('instanceId');
  if (instanceId && instanceId.length <= 192) filters.set('instanceId', instanceId);
  const search = params.get('search')?.slice(0, 200);
  if (search) filters.set('search', search);
  const status = params.get('status');
  if (status && /^(running|creating|destroy_failed|destroyed|create_failed)$/.test(status)) filters.set('status', status);
  const page = Number(params.get('page'));
  if (Number.isSafeInteger(page) && page > 1) filters.set('page', String(page));
  if (workbenchReturn) filters.set('returnTo', workbenchReturn);
  return filters.size ? `/admin/ranges?${filters}` : '/admin/ranges';
}
