import { redirect } from 'next/navigation';
import { managementReturnPath } from '@/lib/platform-management-navigation';

export default async function WorkbenchAccountDetailPage({ params, searchParams }: {
  params: Promise<{ accountId: string }>; searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  const [{ accountId }, query] = await Promise.all([params, searchParams]);
  const returnTo = typeof query.returnTo === 'string' ? query.returnTo : undefined;
  const safePath = managementReturnPath(returnTo, 'accounts');
  const filters = new URLSearchParams(safePath.split('?')[1]);
  if (filters.get('lifecycle') === 'class_managed') filters.set('view', 'learners');
  filters.delete('workspaceId');
  filters.delete('lifecycle');
  filters.set('account', accountId);
  redirect(`/admin/workbench/accounts?${filters}`);
}
