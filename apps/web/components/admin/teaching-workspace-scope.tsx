'use client';

import { useCallback, useMemo, useRef } from 'react';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { useAdminSession } from './use-admin-session';
import { AdminNotice } from './shared/admin-notice';

export function useTeachingWorkspaceScope() {
  const session = useAdminSession();
  const current = useCloudWorkspace();
  const workspace = current?.workspace ?? null;
  const ready = current?.isReady === true && !current.isSwitching;
  const profile = current?.isReady ? current.profile : null;
  const isPlatformAdmin = profile?.isPlatformManager === true;
  const contextKey = useMemo(() => JSON.stringify([session.profile?.id, profile?.rbacMode, profile?.isPlatformManager,
    profile?.permissionGrants, workspace?.id, ready]), [session.profile?.id, profile, workspace?.id, ready]);
  const source = `${contextKey}:current`;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const isCurrent = useCallback(() => sourceRef.current === source, [source]);

  return { session, profile, workspace, scope: 'current' as const, source, isCurrent, isPlatformAdmin, ready,
    canLoad: ready && Boolean(workspace),
    writableWorkspace: ready && workspace !== null && !workspace.isReadOnly && workspace.id !== 'legacy-unbound',
  };
}

export function TeachingReadOnlyNotice({ context }: { context: ReturnType<typeof useTeachingWorkspaceScope> }) {
  return context.workspace?.isReadOnly
    ? <AdminNotice className="mt-3" tone="warning">当前资料为只读。</AdminNotice> : null;
}

export function teachingErrorMessage(message: string, isPlatformAdmin: boolean) {
  if (!/空间|云账号|工作区|workspace|legacy-unbound/i.test(message)) return message;
  return isPlatformAdmin ? '教学数据暂不可用，请在工作台的「基础配置」核对配置。' : '账号尚未配置或配置不可用，请联系管理员。';
}
