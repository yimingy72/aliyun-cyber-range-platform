'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminRoutePlaceholder } from '@/components/admin/shared/content-activity';
import { useCallback, useState } from 'react';
import { fetchPlatformRoles } from '@/lib/platform-accounts-api';
import { Button } from '@/components/ui/button';
import { PlatformAccountDetailDialog } from './platform-account-detail-dialog';
import { managementReturnPath } from '@/lib/platform-management-navigation';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { useAdminData } from './use-admin-data';
import { usePlatformManagement } from './use-platform-management';

export function PlatformAccountDetailScreen({ accountId, returnTo }: { accountId: string; returnTo?: string }) {
  const context = usePlatformManagement();
  return <AccountDetailContent key={`${context.source}:${accountId}`} accountId={accountId} returnTo={managementReturnPath(returnTo, 'accounts')} context={context} />;
}

function AccountDetailContent({ accountId, returnTo, context }: { accountId: string; returnTo: string; context: ReturnType<typeof usePlatformManagement> }) {
  const router = useAdminRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const loader = useCallback(fetchPlatformRoles, []);
  const catalog = useAdminData(loader, context.isPlatformAdmin);
  if (!context.ready) return <AdminRoutePlaceholder />;
  if (!context.isPlatformAdmin || !context.session.token || !context.profile) return <AdminNotice tone="error">当前账号无权管理平台用户。</AdminNotice>;
  return <div className="admin-screen">
    <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
    {catalog.error ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={() => void catalog.reload()}>重试角色配置</Button>}>{catalog.error}</AdminNotice> : null}
    {!context.writable ? <AdminNotice tone="info">当前环境仅供查看，尚未开放账号与角色修改。</AdminNotice> : null}
    <PlatformAccountDetailDialog presentation="page" id={accountId} actorId={context.profile.id} token={context.session.token}
      writable={context.writable && Boolean(catalog.data)} roles={catalog.data ?? []} onClose={() => router.push(returnTo)} onChanged={() => { if (accountId === context.profile?.id) context.refreshAccess?.(); }} onNotice={setNotice} />
  </div>;
}
