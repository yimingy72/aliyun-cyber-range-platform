import { redirect } from 'next/navigation';
import { managementReturnPath } from '@/lib/platform-management-navigation';

export default async function WorkbenchRoleDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ roleId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ roleId }, query] = await Promise.all([params, searchParams]);
  const back = managementReturnPath(
    typeof query.returnTo === 'string' ? query.returnTo : undefined,
    'roles',
  );
  const queryIdx = back.indexOf('?');
  const listParams = new URLSearchParams(queryIdx >= 0 ? back.slice(queryIdx + 1) : '');
  listParams.set('roleId', roleId);
  if (query.edit === '1') listParams.set('edit', '1');
  if (query.saved === '1') listParams.set('saved', '1');
  redirect(`/admin/workbench/roles?${listParams}`);
}
