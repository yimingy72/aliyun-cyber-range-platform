import { beforeEach, describe, expect, it } from 'vitest';

import type { AdminSessionPayload } from './admin-types';
import {
  ADMIN_SESSION_GENERATION_STORAGE_KEY,
  ADMIN_SESSION_STORAGE_KEY,
  adminSessionSnapshot,
  clearAdminSession,
  invalidateAdminSessionForLogout,
  readAdminSession,
  parseAdminSessionPayload,
  subscribeAdminSession,
  writeAdminSession,
} from './admin-auth-storage';

const storage = new Map<string, string>();

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
});

function createSession(overrides?: Partial<AdminSessionPayload>): AdminSessionPayload {
  return {
    token: overrides?.token ?? 'access-token',
    idToken: overrides?.idToken,
    refreshToken: overrides?.refreshToken ?? 'refresh-token',
    profile: {
      id: overrides?.profile?.id ?? 'admin-id',
      username: overrides?.profile?.username ?? 'admin',
      role: overrides?.profile?.role ?? 'admin',
    },
  };
}

describe('admin auth storage', () => {
  beforeEach(() => {
    storage.clear();
    clearAdminSession();
    storage.clear();
  });

  it('assigns the current generation to a normal session write', () => {
    const session = writeAdminSession(createSession());

    expect((session as { sessionGeneration?: number } | null)?.sessionGeneration).toBe(0);
    expect(readAdminSession()).toEqual(session);
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY) ?? '{}').sessionGeneration).toBe(0);
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('0');
  });

  it('preserves verified preset and custom role names without combining namesakes', () => {
    const profile = { ...createSession().profile, rbacMode: 'enforce' as const, modules: [], workspaceOptional: true,
      permissions: [], permissionGrants: [], roles: [
        { id: 'teacher', name: '老师' }, { id: 'author', name: '靶场制作者' },
        { id: 'custom-a', name: '值班老师' }, { id: 'custom-b', name: '值班老师' },
      ] };
    writeAdminSession({ ...createSession(), profile });
    expect(readAdminSession()?.profile).toEqual(profile);
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY) ?? '{}').profile.roles).toEqual(profile.roles);
  });

  it('accepts older enforced sessions without inventing role names', () => {
    const profile = { ...createSession().profile, rbacMode: 'enforce' as const, modules: [], workspaceOptional: true,
      permissions: [], permissionGrants: [] };
    expect(writeAdminSession({ ...createSession(), profile })?.profile).toEqual(profile);
    expect(readAdminSession()?.profile.roles).toBeUndefined();
  });

  it.each([null, {}, [null], [{ id: '', name: '老师' }], [{ id: 'teacher', name: '  ' }],
    [{ id: 1, name: '老师' }], [{ id: 'teacher', name: false }]])('rejects malformed enforced role metadata %j', roles => {
    const profile = { ...createSession().profile, rbacMode: 'enforce', modules: [], workspaceOptional: true,
      permissions: [], permissionGrants: [], roles };
    expect(parseAdminSessionPayload({ ...createSession(), profile })).toBeNull();
  });

  it.each(['off', 'shadow'])('omits role metadata from a %s session', rbacMode => {
    const profile = { ...createSession().profile, rbacMode, roles: [{ id: 'teacher', name: '老师' }] };
    const result = parseAdminSessionPayload({ ...createSession(), profile });
    expect(result?.profile.roles).toBeUndefined();
    expect(result?.profile.rbacMode).toBe(rbacMode);
  });

  it('preserves the verified learner alias and current class for a fresh password-change context', () => {
    const profile = { id: 'learner-a', username: 'student01', role: 'user' as const, accountLifecycle: 'class_managed' as const,
      learnerLogin: { username: 'student01', classId: 'class-a', classCode: 'SEC-A' } };
    writeAdminSession({ ...createSession(), profile });
    expect(readAdminSession()?.profile).toEqual(profile);
  });

  it('rejects inconsistent learner metadata rather than silently treating it as staff', () => {
    const profile = { id: 'learner-a', username: 'student01', role: 'user' as const, accountLifecycle: 'staff' as const,
      learnerLogin: { username: 'student01', classId: 'class-a', classCode: 'SEC-A' } };
    expect(writeAdminSession({ ...createSession(), profile })).toBeNull();
    expect(readAdminSession()).toBeNull();
  });

  it('preserves only the current class display fields and accepts older profiles without them', () => {
    const profile = { id: 'learner-a', username: '同名学员', role: 'user' as const, accountLifecycle: 'class_managed' as const,
      currentClass: { name: '安全班', expiresAt: '2099-01-01T00:00:00.000Z', otherLearners: ['private'] } };
    expect(writeAdminSession({ ...createSession(), profile })?.profile.currentClass).toEqual({ name: '安全班', expiresAt: '2099-01-01T00:00:00.000Z' });
    expect(writeAdminSession({ ...createSession(), profile: { ...profile, currentClass: undefined } })?.profile.currentClass).toBeUndefined();
    expect(parseAdminSessionPayload({ ...createSession(), profile: { ...profile, currentClass: { name: '安全班', expiresAt: 'invalid' } } })).toBeNull();
    expect(parseAdminSessionPayload({ ...createSession(), profile: { ...profile, accountLifecycle: 'staff' } })).toBeNull();
  });

  it('increments the generation and clears the session for explicit logout', () => {
    writeAdminSession(createSession());

    invalidateAdminSessionForLogout();

    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('1');
    expect(readAdminSession()).toBeNull();
  });

  it('rejects a stale session write after explicit logout', () => {
    const staleSession = writeAdminSession(createSession());

    invalidateAdminSessionForLogout();

    expect(writeAdminSession(staleSession as AdminSessionPayload)).toBeNull();
    expect(storage.get(ADMIN_SESSION_STORAGE_KEY)).toBeUndefined();
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('1');
  });

  it('rejects a late stale record after the logout generation advances', () => {
    const staleSession = writeAdminSession(createSession());
    const staleRecord = storage.get(ADMIN_SESSION_STORAGE_KEY);

    expect((staleSession as { sessionGeneration?: number } | null)?.sessionGeneration).toBe(0);
    expect(staleRecord).toBeTruthy();

    invalidateAdminSessionForLogout();
    storage.set(ADMIN_SESSION_STORAGE_KEY, staleRecord as string);

    expect(readAdminSession()).toBeNull();
    expect(storage.get(ADMIN_SESSION_STORAGE_KEY)).toBeUndefined();
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('1');
  });

  it('rejects an untagged legacy record after logout generation advances', () => {
    storage.set(ADMIN_SESSION_GENERATION_STORAGE_KEY, '1');
    storage.set(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(createSession()));

    expect(readAdminSession()).toBeNull();
    expect(storage.get(ADMIN_SESSION_STORAGE_KEY)).toBeUndefined();
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('1');
  });
  it('observes a different tab replacing its login without writing back an intermediate record', () => {
    const login = writeAdminSession(createSession())!;
    const previous = storage.get(ADMIN_SESSION_STORAGE_KEY);
    const unsubscribe = subscribeAdminSession(() => {});
    try {
      storage.set(ADMIN_SESSION_GENERATION_STORAGE_KEY, '1');
      window.dispatchEvent(new StorageEvent('storage', { key: ADMIN_SESSION_GENERATION_STORAGE_KEY }));
      expect(adminSessionSnapshot()).toBeNull();
      expect(storage.get(ADMIN_SESSION_STORAGE_KEY)).toBe(previous);
      storage.set(ADMIN_SESSION_STORAGE_KEY, JSON.stringify({ ...login, sessionGeneration: 1 }));
      window.dispatchEvent(new StorageEvent('storage', { key: ADMIN_SESSION_STORAGE_KEY }));
      expect(adminSessionSnapshot()).toMatchObject({ token: login.token, sessionGeneration: 1 });
    } finally {
      unsubscribe();
    }
  });

  it('migrates an untagged legacy record only at generation zero', () => {
    storage.set(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(createSession()));

    expect(readAdminSession()?.sessionGeneration).toBe(0);
    expect(JSON.parse(storage.get(ADMIN_SESSION_STORAGE_KEY) ?? '{}').sessionGeneration).toBe(0);
  });

  it('rejects a persisted session from an older generation without erasing the marker', () => {
    storage.set(ADMIN_SESSION_GENERATION_STORAGE_KEY, '3');
    storage.set(
      ADMIN_SESSION_STORAGE_KEY,
      JSON.stringify({
        ...createSession(),
        sessionGeneration: 2,
      }),
    );

    expect(readAdminSession()).toBeNull();
    expect(storage.get(ADMIN_SESSION_STORAGE_KEY)).toBeUndefined();
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('3');
  });

  it('assigns the newer generation to a session written after explicit logout', () => {
    writeAdminSession(createSession());
    invalidateAdminSessionForLogout();

    const session = writeAdminSession(createSession({ token: 'next-access-token' }));

    expect((session as { sessionGeneration?: number } | null)?.sessionGeneration).toBe(1);
    expect(readAdminSession()).toEqual(session);
    expect(storage.get(ADMIN_SESSION_GENERATION_STORAGE_KEY)).toBe('1');
  });
});
