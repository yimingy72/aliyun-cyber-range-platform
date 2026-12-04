import { AuthorizationRoleDetailScreen } from '@/components/admin/authorization-role-detail-screen';

export default async function WorkbenchRoleCreatePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  return <AuthorizationRoleDetailScreen copyFrom={typeof query.copyFrom === 'string' ? query.copyFrom : undefined} returnTo={typeof query.returnTo === 'string' ? query.returnTo : undefined} />;
}
