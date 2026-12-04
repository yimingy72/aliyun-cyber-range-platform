import type { AdminProfile, AdminSessionPayload } from './admin-types';

export const ADMIN_SESSION_STORAGE_KEY = 'aliyun-cyber-range-admin-session';
export const ADMIN_SESSION_GENERATION_STORAGE_KEY = 'aliyun-cyber-range-admin-session-generation';
const LEGACY_ADMIN_TOKEN_STORAGE_KEY = 'aliyun-cyber-range-admin-token';
const ADMIN_SESSION_STORAGE_EVENT = 'aliyun-cyber-range-admin-session-change';
let cachedSerializedSession: string | null = null;
let cachedSession: AdminSessionPayload | null = null;

function normalizeAdminText(value: unknown) {
  if (typeof value !== 'string') {
    return null;
  }

  const normalizedValue = value.trim();

  return normalizedValue ? normalizedValue : null;
}

function normalizeAdminProfile(profile: unknown): AdminProfile | null {
  if (!profile || typeof profile !== 'object') {
    return null;
  }

  const nextProfile = profile as Record<string, unknown>;
  const id = normalizeAdminText(nextProfile.id);
  const username = normalizeAdminText(nextProfile.username);
  const role = nextProfile.role;

  if (!id || !username || (role !== 'admin' && role !== 'user')) {
    return null;
  }
  const accountLifecycle = nextProfile.accountLifecycle;
  const learnerLogin = nextProfile.learnerLogin as Record<string, unknown> | undefined;
  const currentClass = nextProfile.currentClass as Record<string, unknown> | undefined;
  if (accountLifecycle !== undefined && accountLifecycle !== 'staff' && accountLifecycle !== 'class_managed' && accountLifecycle !== 'legacy_review') return null;
  if (learnerLogin !== undefined && (accountLifecycle !== 'class_managed' || !learnerLogin || typeof learnerLogin !== 'object'
    || !normalizeAdminText(learnerLogin.username) || !normalizeAdminText(learnerLogin.classId) || !normalizeAdminText(learnerLogin.classCode))) return null;
  if (currentClass !== undefined && (accountLifecycle !== 'class_managed' || !currentClass || typeof currentClass !== 'object'
    || !normalizeAdminText(currentClass.name) || (currentClass.expiresAt !== null
      && (typeof currentClass.expiresAt !== 'string' || !Number.isFinite(Date.parse(currentClass.expiresAt)))))) return null;

  const mode = nextProfile.rbacMode;
  if (mode !== undefined && !['off', 'shadow', 'enforce'].includes(String(mode))) return null;
  const roles = nextProfile.roles;
  if (mode === 'enforce' && roles !== undefined && (!Array.isArray(roles)
    || roles.some(role => !role || typeof role !== 'object'
      || !normalizeAdminText(role.id) || !normalizeAdminText(role.name)))) return null;
  if (mode === 'enforce' && (!Array.isArray(nextProfile.modules)
    || nextProfile.modules.some(value => !['workbench', 'range', 'teaching', 'assessment'].includes(value))
    || typeof nextProfile.workspaceOptional !== 'boolean'
    || !Array.isArray(nextProfile.permissions) || nextProfile.permissions.some(value => typeof value !== 'string')
    || !Array.isArray(nextProfile.permissionGrants) || nextProfile.permissionGrants.some(grant => !grant
      || !['platform', 'workspace', 'class'].includes(grant.scopeType) || typeof grant.scopeId !== 'string'
      || !Array.isArray(grant.permissions) || grant.permissions.some((value: unknown) => typeof value !== 'string')))) return null;

  return {
    id,
    username,
    role,
    ...(accountLifecycle ? { accountLifecycle } : {}),
    ...(learnerLogin ? { learnerLogin: { username: learnerLogin.username as string, classId: learnerLogin.classId as string,
      classCode: learnerLogin.classCode as string } } : {}),
    ...(currentClass ? { currentClass: { name: currentClass.name as string, expiresAt: currentClass.expiresAt as string | null } } : {}),
    ...(mode ? { rbacMode: mode as AdminProfile['rbacMode'] } : {}),
    ...(mode === 'enforce' ? {
      ...(roles !== undefined ? { roles: (roles as NonNullable<AdminProfile['roles']>).map(({ id, name }) => ({ id, name })) } : {}),
      modules: nextProfile.modules as AdminProfile['modules'],
      workspaceOptional: nextProfile.workspaceOptional as boolean,
      permissions: nextProfile.permissions as string[],
      permissionGrants: nextProfile.permissionGrants as AdminProfile['permissionGrants'],
    } : {}),
    ...(typeof nextProfile.isPlatformManager === 'boolean' ? { isPlatformManager: nextProfile.isPlatformManager } : {}),
    ...(nextProfile.cloudWorkspaceId === null || typeof nextProfile.cloudWorkspaceId === 'string'
      ? { cloudWorkspaceId: nextProfile.cloudWorkspaceId as string | null } : {}),
  };
}

function normalizeAdminSessionGeneration(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readAdminSessionGeneration() {
  if (typeof window === 'undefined') {
    return 0;
  }

  const storedGeneration = window.localStorage.getItem(ADMIN_SESSION_GENERATION_STORAGE_KEY);
  if (!storedGeneration || !storedGeneration.trim()) {
    return 0;
  }

  const generation = Number(storedGeneration);

  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
}

export function parseAdminSessionPayload(session: unknown): AdminSessionPayload | null {
  if (!session || typeof session !== 'object') {
    return null;
  }

  const nextSession = session as Record<string, unknown>;
  const token = normalizeAdminText(nextSession.token);
  const idToken = nextSession.idToken === undefined ? undefined : normalizeAdminText(nextSession.idToken);
  const refreshToken = nextSession.refreshToken === undefined ? undefined : normalizeAdminText(nextSession.refreshToken);
  const sessionGeneration =
    nextSession.sessionGeneration === undefined
      ? undefined
      : normalizeAdminSessionGeneration(nextSession.sessionGeneration);
  const profile = normalizeAdminProfile(nextSession.profile);

  if (!token || !profile || sessionGeneration === null) {
    return null;
  }

  return {
    token,
    idToken,
    refreshToken,
    ...(sessionGeneration === undefined ? {} : { sessionGeneration }),
    profile,
  };
}

function clearAdminSessionRecord() {
  window.localStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
}

function clearLegacyAdminTokenRecord() {
  window.localStorage.removeItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY);
}

function updateCachedSession(serializedSession: string | null, session: AdminSessionPayload | null) {
  cachedSerializedSession = serializedSession;
  cachedSession = session;
}

function emitAdminSessionChanged() {
  if (typeof window === 'undefined') {
    return;
  }

  window.dispatchEvent(new Event(ADMIN_SESSION_STORAGE_EVENT));
}

export function readAdminSession() {
  return readStoredSession(true);
}

function readStoredSession(repairStorage: boolean) {
  if (typeof window === 'undefined') {
    return null;
  }

  const storedSession = window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
  const currentGeneration = readAdminSessionGeneration();

  if (!storedSession) {
    if (repairStorage && window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) {
      clearLegacyAdminTokenRecord();
    }
    updateCachedSession(null, null);
    return null;
  }

  if (storedSession === cachedSerializedSession) {
    if (cachedSession?.sessionGeneration === currentGeneration) {
      return cachedSession;
    }

    if (repairStorage) clearAdminSessionRecord();
    updateCachedSession(null, null);
    return null;
  }

  try {
    const normalizedSession = parseAdminSessionPayload(JSON.parse(storedSession));

    if (!normalizedSession || (normalizedSession.sessionGeneration ?? 0) !== currentGeneration) {
      if (repairStorage) {
        clearAdminSessionRecord();
        if (!normalizedSession) clearLegacyAdminTokenRecord();
      }
      updateCachedSession(null, null);
      return null;
    }

    const sessionWithGeneration = {
      ...normalizedSession,
      sessionGeneration: currentGeneration,
    };
    const serializedSession = JSON.stringify(sessionWithGeneration);

    if (repairStorage && serializedSession !== storedSession) {
      window.localStorage.setItem(ADMIN_SESSION_STORAGE_KEY, serializedSession);
    }

    if (repairStorage && window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) {
      clearLegacyAdminTokenRecord();
    }

    updateCachedSession(serializedSession, sessionWithGeneration);

    return sessionWithGeneration;
  } catch {
    if (repairStorage) {
      clearAdminSessionRecord();
      clearLegacyAdminTokenRecord();
    }
    updateCachedSession(null, null);
    return null;
  }
}

const sessionListeners = new Set<() => void>();

export function adminSessionSnapshot() {
  return sessionListeners.size ? cachedSession : readAdminSession();
}

function refreshSessionSubscribers(event: Event) {
  // A different tab may be midway through replacing its generation and record.
  // Observe its writes without deleting or normalizing a newer login from this tab.
  readStoredSession(event.type !== 'storage');
  for (const notify of sessionListeners) notify();
}

function handleStorageChange(event: StorageEvent) {
  if (event.key === null || event.key === ADMIN_SESSION_STORAGE_KEY ||
      event.key === ADMIN_SESSION_GENERATION_STORAGE_KEY || event.key === LEGACY_ADMIN_TOKEN_STORAGE_KEY) refreshSessionSubscribers(event);
}

export function subscribeAdminSession(onChange: () => void) {
  if (typeof window === 'undefined') return () => undefined;
  if (!sessionListeners.size) {
    window.addEventListener(ADMIN_SESSION_STORAGE_EVENT, refreshSessionSubscribers);
    window.addEventListener('storage', handleStorageChange);
    window.addEventListener('pageshow', refreshSessionSubscribers);
    readAdminSession();
  }
  sessionListeners.add(onChange);
  return () => {
    sessionListeners.delete(onChange);
    if (sessionListeners.size) return;
    window.removeEventListener(ADMIN_SESSION_STORAGE_EVENT, refreshSessionSubscribers);
    window.removeEventListener('storage', handleStorageChange);
    window.removeEventListener('pageshow', refreshSessionSubscribers);
  };
}

export function writeAdminSession(session: AdminSessionPayload) {
  if (typeof window === 'undefined') {
    return null;
  }

  const normalizedSession = parseAdminSessionPayload(session);

  if (!normalizedSession) {
    clearAdminSession();
    return null;
  }

  const currentGeneration = readAdminSessionGeneration();
  if (
    normalizedSession.sessionGeneration !== undefined &&
    normalizedSession.sessionGeneration !== currentGeneration
  ) {
    return null;
  }

  const sessionWithGeneration = {
    ...normalizedSession,
    sessionGeneration: currentGeneration,
  };
  const serializedSession = JSON.stringify(sessionWithGeneration);

  if (window.localStorage.getItem(ADMIN_SESSION_GENERATION_STORAGE_KEY) !== String(currentGeneration)) {
    window.localStorage.setItem(ADMIN_SESSION_GENERATION_STORAGE_KEY, String(currentGeneration));
  }
  if (window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) {
    clearLegacyAdminTokenRecord();
  }
  if (cachedSession && serializedSession === cachedSerializedSession
    && window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) === serializedSession) return cachedSession;
  window.localStorage.setItem(ADMIN_SESSION_STORAGE_KEY, serializedSession);
  updateCachedSession(serializedSession, sessionWithGeneration);
  emitAdminSessionChanged();

  return sessionWithGeneration;
}

export function clearAdminSession() {
  if (typeof window === 'undefined') {
    return;
  }

  clearAdminSessionRecord();
  clearLegacyAdminTokenRecord();
  updateCachedSession(null, null);
  emitAdminSessionChanged();
}

export function invalidateAdminSessionForLogout() {
  if (typeof window === 'undefined') {
    return;
  }

  const nextGeneration = readAdminSessionGeneration() + 1;

  window.localStorage.setItem(ADMIN_SESSION_GENERATION_STORAGE_KEY, String(nextGeneration));
  clearAdminSession();
}
