import { fetchAuthenticatedAdminProfile, fetchCurrentCloudWorkspace } from './admin-api';
import { resolveAdminApiBaseUrl } from './admin-api-base-url';
import { readAdminSession } from './admin-auth-storage';
import { readAdminOidcTokenExpiresAt } from './admin-oidc';
import type { AdminProfile, AdminSessionPayload } from './admin-types';
import { readStoredCloudWorkspaceSelection } from './cloud-workspace-selection';

export const SESSION_REFRESH_BUFFER_MS = 60_000;
const DOCUMENT_READ_WINDOW_MS = 5000;

export function needsSessionRenewal(expiresAt: number | null, refreshToken: string | null | undefined) {
  return expiresAt !== null && expiresAt - Date.now() <= (refreshToken ? SESSION_REFRESH_BUFFER_MS : 0);
}

export function needsCloudWorkspace(profile: AdminProfile) {
  return profile.rbacMode !== 'enforce' || profile.workspaceOptional !== true || profile.modules?.includes('teaching') === true;
}

function startReads(apiBaseUrl: string, token: string, hint: AdminProfile, hintedId: string | null, verified?: AdminProfile) {
  const profileRequest = verified ? Promise.resolve(verified) : fetchAuthenticatedAdminProfile(apiBaseUrl, token);
  const workspaceRequest = typeof hint.isPlatformManager === 'boolean' && needsCloudWorkspace(hint)
    ? fetchCurrentCloudWorkspace(apiBaseUrl, token, hintedId) : null;
  // Either request can settle before React mounts or after navigation abandons it.
  void profileRequest.catch(() => undefined);
  void workspaceRequest?.catch(() => undefined);
  return { profileRequest, workspaceRequest, hintedId };
}

let initial: {
  session: AdminSessionPayload;
  apiBaseUrl: string;
  reads: ReturnType<typeof startReads>;
  deadline: number;
} | undefined;

export function primeWorkspaceOnDocumentLoad() {
  if (!/^\/admin(?:\/|$)/.test(location.pathname) || /^\/admin\/(?:login|callback)\/?$/.test(location.pathname)) return;
  const session = readAdminSession();
  if (!session) return;
  const expiry = readAdminOidcTokenExpiresAt(session.token);
  if (needsSessionRenewal(expiry, session.refreshToken)) return;
  primeWorkspaceReads(resolveAdminApiBaseUrl(), session);
}

// The callback can hand off the profile it just fetched. Other documents verify the session independently.
export function primeWorkspaceReads(apiBaseUrl: string, session: AdminSessionPayload, verified?: AdminProfile) {
  const hintedId = session.profile.isPlatformManager ? readStoredCloudWorkspaceSelection(session.profile.id) : null;
  const entry = { session, apiBaseUrl, reads: startReads(apiBaseUrl, session.token, session.profile, hintedId, verified),
    deadline: performance.now() + DOCUMENT_READ_WINDOW_MS };
  initial = entry;
  window.setTimeout(() => { if (initial === entry) initial = undefined; }, DOCUMENT_READ_WINDOW_MS);
}

export function takeWorkspaceReads(apiBaseUrl: string, token: string, hint: AdminProfile) {
  const hintedId = hint.isPlatformManager ? readStoredCloudWorkspaceSelection(hint.id) : null;
  const preloaded = initial;
  initial = undefined;
  if (preloaded && preloaded.session === readAdminSession() && preloaded.session.token === token
    && preloaded.session.profile === hint && preloaded.apiBaseUrl === apiBaseUrl
    && preloaded.reads.hintedId === hintedId && performance.now() < preloaded.deadline) return preloaded.reads;
  return startReads(apiBaseUrl, token, hint, hintedId);
}
