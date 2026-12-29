import type { AdminProfile, AdminSessionPayload } from './admin-types';

export const ADMIN_SESSION_STORAGE_KEY = 'aliyun-cyber-range-admin-session';
export const ADMIN_SESSION_GENERATION_STORAGE_KEY = 'aliyun-cyber-range-admin-session-generation';
const LEGACY_ADMIN_TOKEN_STORAGE_KEY = 'aliyun-cyber-range-admin-token';
const ADMIN_SESSION_STORAGE_EVENT = 'aliyun-cyber-range-admin-session-change';
let cachedSerializedSession: string | null = null;
let cachedSession: AdminSessionPayload | null = null;

const normalizeAdminText = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const normalizeAdminSessionGeneration = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function normalizeAdminProfile(profile: unknown): AdminProfile | null {
  if (!profile || typeof profile !== 'object') return null;
  const p = profile as Record<string, unknown>;
  const id = normalizeAdminText(p.id), username = normalizeAdminText(p.username), role = p.role;
  if (!id || !username || (role !== 'admin' && role !== 'user')) return null;

  const accountLifecycle = p.accountLifecycle;
  const learnerLogin = p.learnerLogin as Record<string, unknown> | undefined;
  const currentClass = p.currentClass as Record<string, unknown> | undefined;
  if (accountLifecycle !== undefined && !['staff', 'class_managed', 'legacy_review'].includes(String(accountLifecycle))) return null;
  if (learnerLogin !== undefined && (accountLifecycle !== 'class_managed' || !learnerLogin || typeof learnerLogin !== 'object'
    || !normalizeAdminText(learnerLogin.username) || !normalizeAdminText(learnerLogin.classId) || !normalizeAdminText(learnerLogin.classCode))) return null;
  if (currentClass !== undefined && (accountLifecycle !== 'class_managed' || !currentClass || typeof currentClass !== 'object'
    || !normalizeAdminText(currentClass.name) || (currentClass.expiresAt !== null
      && (typeof currentClass.expiresAt !== 'string' || !Number.isFinite(Date.parse(currentClass.expiresAt)))))) return null;

  const mode = p.rbacMode;
  if (mode !== undefined && !['off', 'shadow', 'enforce'].includes(String(mode))) return null;
  const roles = p.roles;
  if (mode === 'enforce' && roles !== undefined && (!Array.isArray(roles)
    || roles.some(r => !r || typeof r !== 'object' || !normalizeAdminText(r.id) || !normalizeAdminText(r.name)))) return null;
  if (mode === 'enforce' && (!Array.isArray(p.modules)
    || p.modules.some(v => !['workbench', 'range', 'teaching', 'assessment'].includes(v))
    || typeof p.workspaceOptional !== 'boolean'
    || !Array.isArray(p.permissions) || p.permissions.some(v => typeof v !== 'string')
    || !Array.isArray(p.permissionGrants) || p.permissionGrants.some(g => !g
      || !['platform', 'workspace', 'class'].includes(g.scopeType) || typeof g.scopeId !== 'string'
      || !Array.isArray(g.permissions) || g.permissions.some((v: unknown) => typeof v !== 'string')))) return null;

  return {
    id, username, role,
    ...(accountLifecycle ? { accountLifecycle: accountLifecycle as AdminProfile['accountLifecycle'] } : {}),
    ...(learnerLogin ? { learnerLogin: { username: learnerLogin.username as string, classId: learnerLogin.classId as string, classCode: learnerLogin.classCode as string } } : {}),
    ...(currentClass ? { currentClass: { name: currentClass.name as string, expiresAt: currentClass.expiresAt as string | null } } : {}),
    ...(mode ? { rbacMode: mode as AdminProfile['rbacMode'] } : {}),
    ...(mode === 'enforce' ? {
      ...(roles !== undefined ? { roles: (roles as NonNullable<AdminProfile['roles']>).map(({ id: rid, name }) => ({ id: rid, name })) } : {}),
      modules: p.modules as AdminProfile['modules'], workspaceOptional: p.workspaceOptional as boolean,
      permissions: p.permissions as string[], permissionGrants: p.permissionGrants as AdminProfile['permissionGrants'],
    } : {}),
    ...(typeof p.isPlatformManager === 'boolean' ? { isPlatformManager: p.isPlatformManager } : {}),
    ...(p.cloudWorkspaceId === null || typeof p.cloudWorkspaceId === 'string' ? { cloudWorkspaceId: p.cloudWorkspaceId as string | null } : {}),
  };
}

function readAdminSessionGeneration() {
  if (typeof window === 'undefined') return 0;
  const stored = window.localStorage.getItem(ADMIN_SESSION_GENERATION_STORAGE_KEY);
  if (!stored?.trim()) return 0;
  const generation = Number(stored);
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
}

export function parseAdminSessionPayload(session: unknown): AdminSessionPayload | null {
  if (!session || typeof session !== 'object') return null;
  const next = session as Record<string, unknown>;
  const token = normalizeAdminText(next.token);
  const idToken = next.idToken === undefined ? undefined : normalizeAdminText(next.idToken);
  const refreshToken = next.refreshToken === undefined ? undefined : normalizeAdminText(next.refreshToken);
  const sessionGeneration = next.sessionGeneration === undefined ? undefined : normalizeAdminSessionGeneration(next.sessionGeneration);
  const profile = normalizeAdminProfile(next.profile);
  if (!token || !profile || sessionGeneration === null) return null;
  return { token, idToken, refreshToken, ...(sessionGeneration === undefined ? {} : { sessionGeneration }), profile };
}

const clearAdminSessionRecord = () => window.localStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
const clearLegacyAdminTokenRecord = () => window.localStorage.removeItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY);
const updateCachedSession = (serialized: string | null, session: AdminSessionPayload | null) => {
  cachedSerializedSession = serialized;
  cachedSession = session;
};
const emitAdminSessionChanged = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event(ADMIN_SESSION_STORAGE_EVENT)); };

export const readAdminSession = () => readStoredSession(true);

function readStoredSession(repairStorage: boolean) {
  if (typeof window === 'undefined') return null;
  const stored = window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
  const currentGeneration = readAdminSessionGeneration();
  if (!stored) {
    if (repairStorage && window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) clearLegacyAdminTokenRecord();
    updateCachedSession(null, null);
    return null;
  }
  if (stored === cachedSerializedSession) {
    if (cachedSession?.sessionGeneration === currentGeneration) return cachedSession;
    if (repairStorage) clearAdminSessionRecord();
    updateCachedSession(null, null);
    return null;
  }
  try {
    const normalized = parseAdminSessionPayload(JSON.parse(stored));
    if (!normalized || (normalized.sessionGeneration ?? 0) !== currentGeneration) {
      if (repairStorage) { clearAdminSessionRecord(); if (!normalized) clearLegacyAdminTokenRecord(); }
      updateCachedSession(null, null);
      return null;
    }
    const withGen = { ...normalized, sessionGeneration: currentGeneration };
    const serialized = JSON.stringify(withGen);
    if (repairStorage && serialized !== stored) window.localStorage.setItem(ADMIN_SESSION_STORAGE_KEY, serialized);
    if (repairStorage && window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) clearLegacyAdminTokenRecord();
    updateCachedSession(serialized, withGen);
    return withGen;
  } catch {
    if (repairStorage) { clearAdminSessionRecord(); clearLegacyAdminTokenRecord(); }
    updateCachedSession(null, null);
    return null;
  }
}

const sessionListeners = new Set<() => void>();
export const adminSessionSnapshot = () => (sessionListeners.size ? cachedSession : readAdminSession());

function refreshSessionSubscribers(event: Event) {
  readStoredSession(event.type !== 'storage');
  for (const notify of sessionListeners) notify();
}

function handleStorageChange(event: StorageEvent) {
  if (event.key === null || event.key === ADMIN_SESSION_STORAGE_KEY
    || event.key === ADMIN_SESSION_GENERATION_STORAGE_KEY || event.key === LEGACY_ADMIN_TOKEN_STORAGE_KEY) {
    refreshSessionSubscribers(event);
  }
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
  if (typeof window === 'undefined') return null;
  const normalized = parseAdminSessionPayload(session);
  if (!normalized) { clearAdminSession(); return null; }
  const currentGeneration = readAdminSessionGeneration();
  if (normalized.sessionGeneration !== undefined && normalized.sessionGeneration !== currentGeneration) return null;

  const withGen = { ...normalized, sessionGeneration: currentGeneration };
  const serialized = JSON.stringify(withGen);
  if (window.localStorage.getItem(ADMIN_SESSION_GENERATION_STORAGE_KEY) !== String(currentGeneration)) {
    window.localStorage.setItem(ADMIN_SESSION_GENERATION_STORAGE_KEY, String(currentGeneration));
  }
  if (window.localStorage.getItem(LEGACY_ADMIN_TOKEN_STORAGE_KEY) !== null) clearLegacyAdminTokenRecord();
  if (cachedSession && serialized === cachedSerializedSession && window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) === serialized) return cachedSession;
  window.localStorage.setItem(ADMIN_SESSION_STORAGE_KEY, serialized);
  updateCachedSession(serialized, withGen);
  emitAdminSessionChanged();
  return withGen;
}

export function clearAdminSession() {
  if (typeof window === 'undefined') return;
  clearAdminSessionRecord();
  clearLegacyAdminTokenRecord();
  updateCachedSession(null, null);
  emitAdminSessionChanged();
}

export function invalidateAdminSessionForLogout() {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(ADMIN_SESSION_GENERATION_STORAGE_KEY, String(readAdminSessionGeneration() + 1));
  clearAdminSession();
}
