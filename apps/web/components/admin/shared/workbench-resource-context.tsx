'use client';

import { AdminRouteLink } from '../shared/admin-route-link';
import { ReadAdminRouteQuery, type AdminRouteQuery } from '../admin-page-cache';
import { Button } from '@/components/ui/button';

export function workbenchReturnHref(value: string | null) {
  if (!value || value.split('?')[0] !== '/admin/workbench' || value.includes('#')) return null;
  const requested = new URLSearchParams(value.split('?')[1]);
  const allowed = new URLSearchParams();
  if ([...requested.keys()].some(key => !['instanceView', 'instancePage', 'date'].includes(key))) return null;
  if (requested.get('instanceView') === 'current') allowed.set('instanceView', 'current');
  const page = requested.get('instancePage');
  if (page && /^\d+$/.test(page) && Number.isSafeInteger(Number(page)) && Number(page) > 1) allowed.set('instancePage', page);
  const date = requested.get('date');
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) allowed.set('date', date);
  return `/admin/workbench${allowed.size ? `?${allowed}` : ''}`;
}

export function WorkbenchResourceContext({ onReturn }: { onReturn?: () => void } = {}) {
  return <ReadAdminRouteQuery>{params => <WorkbenchResourceLinks params={params} onReturn={onReturn} />}</ReadAdminRouteQuery>;
}

function WorkbenchResourceLinks({ params, onReturn }: { params: AdminRouteQuery; onReturn?: () => void }) {
  const returnTo = workbenchReturnHref(params.get('returnTo'));
  const creator = !onReturn && params.get('creator') === 'me';
  const focused = !onReturn && (params.has('instanceId') || params.has('assetId') || params.has('templateId'));
  if (!returnTo && !creator && !focused) return null;
  if (onReturn) return returnTo ? <Button size="sm" variant="outline" onClick={onReturn}>返回工作台</Button> : null;
  function clearFilter() {
    const next = new URLSearchParams(params.toString());
    next.delete('creator'); next.delete('instanceId'); next.delete('assetId'); next.delete('templateId');
    if (next.get('action') === 'launch') next.delete('action');
    window.history.replaceState(null, '', `${window.location.pathname}${next.size ? `?${next}` : ''}`);
  }
  return <div className="mt-3 flex flex-wrap items-center gap-2">
    {returnTo ? <Button asChild size="sm" variant="outline"><AdminRouteLink href={returnTo}>返回工作台</AdminRouteLink></Button> : null}
    {creator ? <span className="admin-pill">我创建的</span> : null}
    {creator || focused ? <Button size="sm" variant="ghost" onClick={clearFilter}>清除资源筛选</Button> : null}
  </div>;
}
