'use client';

import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { fetchCurrentCloudWorkspace, switchCloudWorkspace } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { readCloudWorkspaceSelection, readStoredCloudWorkspaceSelection, setCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import type { AdminProfile, CloudProvider, CloudWorkspaceView } from '@/lib/admin-types';
import { readAdminSession, writeAdminSession } from '@/lib/admin-auth-storage';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import { readAdminOidcTokenExpiresAt } from '@/lib/admin-oidc';
import { needsCloudWorkspace, needsSessionRenewal, takeWorkspaceReads } from '@/lib/admin-workspace-bootstrap';
import { useAdminSession } from './use-admin-session';

type WorkspaceContext = {
  workspace: CloudWorkspaceView | null;
  profile: AdminProfile | null;
  isReady: boolean;
  isSwitching: boolean;
  error: string | null;
  retry: () => void;
  resetSelection: () => void;
  refreshCurrent: () => Promise<void>;
  switchTo: (workspaceId: string) => Promise<void>;
};

const CloudWorkspaceContext = createContext<WorkspaceContext | null>(null);
export function useCloudWorkspace() { return useContext(CloudWorkspaceContext); }
export function cloudProviderLabel(provider: CloudProvider) {
  if (provider === 'tencent_cloud') return '腾讯云';
  if (provider === 'openstack') return 'OpenStack';
  return '阿里云';
}

function authorizationKey(profile: AdminProfile | null, verified: AdminProfile | null = null) {
  if (!profile) return '';
  const previous = verified?.id === profile.id ? verified : null;
  return JSON.stringify({
    id: profile.id, role: profile.role, mode: profile.rbacMode ?? previous?.rbacMode ?? 'off',
    manager: profile.isPlatformManager ?? previous?.isPlatformManager ?? false,
    home: profile.cloudWorkspaceId === undefined ? previous?.cloudWorkspaceId ?? null : profile.cloudWorkspaceId,
    modules: profile.modules ?? [], permissions: profile.permissions ?? [],
    grants: profile.permissionGrants ?? [], optional: profile.workspaceOptional ?? false,
    learnerClass: profile.learnerLogin?.classId ?? null, classExpiresAt: profile.currentClass?.expiresAt ?? null,
  });
}

export function CloudWorkspaceProvider({ children }: { children: ReactNode }) {
  const session = useAdminSession();
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const [workspace, setWorkspace] = useState<CloudWorkspaceView | null>(null);
  const [verifiedProfile, setVerifiedProfile] = useState<AdminProfile | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const identity = session.profile?.id ?? null;
  const loginIdentity = `${session.sessionGeneration ?? ''}:${identity ?? ''}`;
  const profileKey = useMemo(() => authorizationKey(session.profile, verifiedProfile), [session.profile, verifiedProfile]);
  const source = `${loginIdentity}:${profileKey}`;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const switching = useRef(false);
  const loadedIdentity = useRef<string | null>(null);
  const loadedProfile = useRef<string | null>(null);
  const refreshRevision = useRef(0);
  const recoveryProfile = useRef<{ source: string; profile: AdminProfile } | null>(null);

  useEffect(() => {
    const { token, profile: hint } = session;
    if (!session.isReady || !token || !hint || !identity) return;
    const expiresAt = readAdminOidcTokenExpiresAt(token);
    if (needsSessionRenewal(expiresAt, session.refreshToken)) {
      if (!session.refreshToken) session.logout();
      return;
    }
    // Token renewal keeps the selected data space and mounted pages intact.
    if (loadedIdentity.current === loginIdentity && loadedProfile.current === profileKey && attempt === 0) return;
    let current = true;
    ++refreshRevision.current;
    setIsReady(false);
    setError(null);
    setWorkspace(null);
    setVerifiedProfile(null);
    queueMicrotask(async () => {
      if (!current) return;
      const startingSession = readAdminSession();
      if (startingSession?.token !== token || startingSession.profile.id !== identity || startingSession.sessionGeneration !== session.sessionGeneration) return;
      let isPlatformAdmin = false;
      try {
        const { profileRequest, workspaceRequest, hintedId } = takeWorkspaceReads(apiBaseUrl, token, hint);
        const profile = await profileRequest;
        if (!current) return;
        if (profile.id !== identity || !profile.username || (profile.role !== 'admin' && profile.role !== 'user')) throw new Error('登录身份返回异常。');
        recoveryProfile.current = { source, profile };
        isPlatformAdmin = profile.isPlatformManager === true;
        const storedId = isPlatformAdmin ? readStoredCloudWorkspaceSelection(identity) : null;
        if (!isPlatformAdmin) setCloudWorkspaceSelection(profile.id, null);
        const result = needsCloudWorkspace(profile)
          ? await (workspaceRequest && hintedId === storedId ? workspaceRequest : fetchCurrentCloudWorkspace(apiBaseUrl, token, storedId))
          : null;
        if (!current) return;
        const storedSession = readAdminSession();
        if (storedSession?.token !== token || storedSession.profile.id !== identity || storedSession.sessionGeneration !== startingSession.sessionGeneration) return;
        if (expiresAt !== null && expiresAt <= Date.now()) {
          if (!session.refreshToken) session.logout();
          return;
        }
        if (isPlatformAdmin && storedId !== readStoredCloudWorkspaceSelection(identity)) {
          setAttempt(value => value + 1);
          return;
        }
        if (needsCloudWorkspace(profile) && storedId && result?.id !== storedId) throw new Error('返回的云账号工作空间不一致，请重新选择。');
        setCloudWorkspaceSelection(profile.id, result?.id ?? null);
        setWorkspace(result);
        setVerifiedProfile(profile);
        loadedIdentity.current = loginIdentity;
        const saved = writeAdminSession({ ...storedSession, profile });
        loadedProfile.current = authorizationKey(saved?.profile ?? null, profile);
        setIsReady(true);
        if (attempt) setAttempt(0);
      } catch (failure: unknown) {
        if (current) {
          if (isUnauthorizedAdminError(failure)) session.logout();
          else setError(isPlatformAdmin && failure instanceof Error ? failure.message : '账号配置加载失败，请重试或联系管理员。');
        }
      }
    });
    return () => { current = false; };
  }, [apiBaseUrl, attempt, identity, loginIdentity, session.isReady, session.token, profileKey]);

  const ready = isReady && loadedIdentity.current === loginIdentity && loadedProfile.current === profileKey;
  const switchTo = useCallback(async (workspaceId: string) => {
    if (!ready || sourceRef.current !== source || verifiedProfile?.isPlatformManager !== true) throw new Error('当前账号不能更改此配置，请联系管理员。');
    if (!session.token || !identity || switching.current || workspaceId === workspace?.id) return;
    switching.current = true;
    ++refreshRevision.current;
    setIsSwitching(true);
    const requestSource = source;
    try {
      const next = await switchCloudWorkspace(apiBaseUrl, session.token, workspaceId);
      if (sourceRef.current !== requestSource) return;
      if (next.id !== workspaceId) throw new Error('切换返回的云账号工作空间不一致。');
      setCloudWorkspaceSelection(identity, next.id);
      setWorkspace(next);
      setError(null);
    } finally {
      switching.current = false;
      setIsSwitching(false);
    }
  }, [apiBaseUrl, identity, session.token, source, workspace?.id, ready, verifiedProfile?.isPlatformManager]);

  const refreshCurrent = useCallback(async () => {
    if (!session.token || !workspace || !ready || !identity) return;
    const requestSource = source;
    const revision = ++refreshRevision.current;
    const isPlatformAdmin = verifiedProfile?.isPlatformManager === true;
    const next = await fetchCurrentCloudWorkspace(apiBaseUrl, session.token, isPlatformAdmin ? workspace.id : null);
    if (sourceRef.current !== requestSource || revision !== refreshRevision.current
      || isPlatformAdmin && readCloudWorkspaceSelection(identity) !== workspace.id) return;
    if (isPlatformAdmin && (!next || next.id !== workspace.id)) throw new Error('云账号配置返回的工作空间不一致。');
    if (!isPlatformAdmin) setCloudWorkspaceSelection(identity, next?.id ?? null);
    setWorkspace(next);
  }, [apiBaseUrl, identity, session.token, source, workspace, ready, verifiedProfile?.isPlatformManager]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const resetSelection = useCallback(() => {
    if (identity) setCloudWorkspaceSelection(identity, null);
    retry();
  }, [identity, retry]);
  const profile = ready ? verifiedProfile : error && recoveryProfile.current?.source === source ? recoveryProfile.current.profile : null;
  const value = useMemo(() => ({
    workspace, profile, isReady: ready, isSwitching, error, retry, resetSelection, refreshCurrent, switchTo,
  }), [workspace, profile, ready, isSwitching, error, retry, resetSelection, refreshCurrent, switchTo]);

  return <CloudWorkspaceContext.Provider value={value}>{children}</CloudWorkspaceContext.Provider>;
}
