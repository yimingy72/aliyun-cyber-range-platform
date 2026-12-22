import { notFound } from 'next/navigation';
import { UsersScreen } from '../../../components/admin/users-screen';
import { resolveAdminApiBaseUrl } from '../../../lib/admin-api-base-url';
import { isKeycloakAuthMode } from '../../../lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function AdminUsersPage() {
  if (isKeycloakAuthMode()) notFound();
  return <UsersScreen apiBaseUrl={resolveAdminApiBaseUrl()} />;
}
