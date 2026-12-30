'use client';

import { useSearchParams } from 'next/navigation';
import { AuthorizationRolesScreen } from '../../../../components/admin/authorization-roles-screen';

export default function WorkbenchRolesPage() {
  const query = useSearchParams();
  return (
    <AuthorizationRolesScreen
      initialSearch={query.get('search') ?? ''}
      initialType={query.get('type') ?? 'all'}
      initialPage={Math.max(1, Math.floor(Number(query.get('page')) || 1))}
      initialPageSize={Number(query.get('pageSize'))}
      initialRoleId={query.get('roleId') ?? undefined}
      initialEdit={query.get('edit') === '1'}
      initialSaved={query.get('saved') === '1'}
      initialAction={query.get('action') ?? undefined}
      initialCopyFrom={query.get('copyFrom') ?? undefined}
    />
  );
}
