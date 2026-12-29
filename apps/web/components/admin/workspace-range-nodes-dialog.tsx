'use client';

import { useCallback, useRef } from 'react';
import { createAdminHeaders, isVncProxySessionEndpoint, readJson, resolveSameOriginProxyApiBaseUrl } from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import type { ClassHostRights } from './class-host-access';
import { useTheoryRead } from './theory/workspace';
import { AdminNotice } from './shared/admin-notice';
import { ManagedRangeNodes } from './managed-range-nodes';
import { AdminDialog } from './shared/admin-dialog';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';

export function WorkspaceRangeNodesDialog({ apiBaseUrl, token, workspaceId, actorId, rangeId, name, classInstance, canControl, hostRights, deadline, targetAccessMode, platformPortMappings, onClose }: {
  apiBaseUrl: string; token: string; workspaceId: string; actorId: string; rangeId: string; name: string; classInstance: boolean; canControl: boolean; hostRights?: ClassHostRights; deadline?: string | null;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  onClose: () => void;
}) {
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const request = useCallback(async <T,>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) => {
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    const isProxySession = isVncProxySessionEndpoint(path);
    const effectiveBaseUrl = isProxySession ? resolveSameOriginProxyApiBaseUrl(apiBaseUrl) : apiBaseUrl;
    return readJson<T>(await fetch(`${effectiveBaseUrl}${path}`, {
      method,
      headers: createAdminHeaders(activeToken, workspaceId),
      ...(isProxySession ? { credentials: 'include' as const } : {}),
      signal,
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), activeToken);
  }, [apiBaseUrl, workspaceId]);
  const endpoint = `/admin/ranges/${encodeURIComponent(rangeId)}`;
  const connect = Boolean(hostRights?.credentials || hostRights?.vnc);
  const directory = useTheoryRead<{ nodes: { id: string; label: string }[] }>(request, connect
    ? `${endpoint}/class-hosts?action=${hostRights?.credentials ? 'credentials' : 'vnc'}` : null);
  return <AdminDialog open size="wide" title="节点管理" description={name} returnFocusId="workspace-range-nodes" onOpenChange={open => { if (!open) onClose(); }}>
    {directory.error && <AdminNotice tone="error">{directory.error}</AdminNotice>}
    <ManagedRangeNodes openWithFacts={!connect}
      targetAccessMode={targetAccessMode}
      platformPortMappings={platformPortMappings}
      nodes={directory.data?.nodes.map(node => ({
        ...node,
        state: null,
        ip: null,
        ...(targetAccessMode ? { targetAccessMode } : {}),
        ...(platformPortMappings?.length
          ? {
              platformPortMappings: platformPortMappings.filter(
                entry => entry.nodeKey === node.id || entry.nodeKey?.startsWith(`dnat-${node.id}-`) || entry.nodeKey?.endsWith(`-${node.id}`),
              ),
            }
          : {}),
      }))}
      hostRights={hostRights} hostEndpoint={endpoint} deadline={deadline} classInstance={classInstance} canControl={canControl} isPlatformAdmin={false} request={request}
      endpoint={`${endpoint}/delegated`} scope={JSON.stringify([actorId, workspaceId])} />
  </AdminDialog>;
}
