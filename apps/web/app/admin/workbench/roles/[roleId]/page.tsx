import { AuthorizationRoleDetailScreen } from '@/components/admin/authorization-role-detail-screen';

export default async function WorkbenchRoleDetailPage({ params, searchParams }: { params: Promise<{ roleId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [{ roleId }, query] = await Promise.all([params, searchParams]);
  return <AuthorizationRoleDetailScreen roleId={roleId} initialEdit={query.edit === '1'} saved={query.saved === '1'} returnTo={typeof query.returnTo === 'string' ? query.returnTo : undefined} />;
}
