'use client';

import { useSearchParams } from 'next/navigation';
import { PlatformAccountsScreen } from '../../../../components/admin/platform-accounts-screen';

export default function WorkbenchAccountsPage() {
  return <PlatformAccountsScreen initialQuery={useSearchParams().toString()} />;
}
