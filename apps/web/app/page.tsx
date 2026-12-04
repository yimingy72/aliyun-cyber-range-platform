'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { useAdminSession } from '../components/admin/use-admin-session';
import { defaultAdminPath } from '../lib/admin-modules';

export default function HomePage() {
  const router = useRouter();
  const session = useAdminSession();

  useEffect(() => {
    if (!session.isReady) {
      return;
    }

    router.replace(defaultAdminPath(session.token ? session.profile : null));
  }, [router, session.isReady, session.profile, session.token]);

  return null;
}
