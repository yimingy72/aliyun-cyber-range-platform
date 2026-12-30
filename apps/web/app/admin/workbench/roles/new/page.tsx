import { redirect } from 'next/navigation';
import { managementReturnPath } from '@/lib/platform-management-navigation';

export default async function WorkbenchRoleCreatePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const back = managementReturnPath(
    typeof query.returnTo === 'string' ? query.returnTo : undefined,
    'roles',
  );
  const queryIdx = back.indexOf('?');
  const listParams = new URLSearchParams(queryIdx >= 0 ? back.slice(queryIdx + 1) : '');
  listParams.set('action', 'create');
  if (typeof query.copyFrom === 'string' && query.copyFrom.trim()) {
    listParams.set('copyFrom', query.copyFrom.trim());
  }
  redirect(`/admin/workbench/roles?${listParams}`);
}
