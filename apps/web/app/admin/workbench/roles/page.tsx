'use client';

import { useSearchParams } from 'next/navigation';
import { AuthorizationRolesScreen } from '../../../../components/admin/authorization-roles-screen';

export default function WorkbenchRolesPage() {
  const query = useSearchParams();
  return <AuthorizationRolesScreen initialSearch={query.get('search') ?? ''}
    initialType={query.get('type') ?? 'all'} initialPage={Math.max(1, Math.floor(Number(query.get('page')) || 1))}
    initialPageSize={Number(query.get('pageSize'))} />;
}
