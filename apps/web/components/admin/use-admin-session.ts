'use client';

import { useCallback, useMemo, useSyncExternalStore } from 'react';

import type { AdminSessionPayload } from '../../lib/admin-types';
import {
  adminSessionSnapshot,
  clearAdminSession,
  readAdminSession,
  subscribeAdminSession,
  writeAdminSession,
} from '../../lib/admin-auth-storage';

export function useAdminSession() {
  // Undefined marks server rendering and hydration. A client-side mount can read the session immediately.
  const session = useSyncExternalStore(subscribeAdminSession, adminSessionSnapshot, () => undefined);
  const isReady = session !== undefined;

  const login = useCallback((nextSession: AdminSessionPayload) => writeAdminSession(nextSession), []);
  const logout = useCallback(() => {
    const stored = readAdminSession();
    if (session?.token && stored?.token === session.token && stored.sessionGeneration === session.sessionGeneration) clearAdminSession();
  }, [session?.token, session?.sessionGeneration]);

  return useMemo(
    () => ({
      token: session?.token ?? null,
      idToken: session?.idToken ?? null,
      refreshToken: session?.refreshToken ?? null,
      sessionGeneration: session?.sessionGeneration,
      profile: session?.profile ?? null,
      isAdmin: session?.profile?.role === 'admin',
      isReady,
      login,
      logout,
    }),
    [isReady, login, logout, session],
  );
}
