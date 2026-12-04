'use client';

import { useCallback } from 'react';
import { createAdminHeaders, readJson } from '@/lib/admin-api';
import type { ClassHostRights } from './class-host-access';
import { useTheoryRead } from './theory/workspace';
import { AdminNotice } from './shared/admin-notice';
import { ManagedRangeNodes } from './managed-range-nodes';
import { AdminDialog } from './shared/admin-dialog';

export function WorkspaceRangeNodesDialog({ apiBaseUrl, token, workspaceId, actorId, rangeId, name, classInstance, canControl, hostRights, deadline, onClose }: {
  apiBaseUrl: string; token: string; workspaceId: string; actorId: string; rangeId: string; name: string; classInstance: boolean; canControl: boolean; hostRights?: ClassHostRights; deadline?: string | null; onClose: () => void;
}) {
  const request = useCallback(async <T,>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) => readJson<T>(await fetch(`${apiBaseUrl}${path}`, {
    method, headers: createAdminHeaders(token, workspaceId), signal, cache: 'no-store', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })), [apiBaseUrl, workspaceId, token]);
  const endpoint = `/admin/ranges/${encodeURIComponent(rangeId)}`;
  const connect = Boolean(hostRights?.credentials || hostRights?.vnc);
  const directory = useTheoryRead<{ nodes: { id: string; label: string }[] }>(request, connect
    ? `${endpoint}/class-hosts?action=${hostRights?.credentials ? 'credentials' : 'vnc'}` : null);
  return <AdminDialog open size="wide" title="节点管理" description={name} returnFocusId="workspace-range-nodes" onOpenChange={open => { if (!open) onClose(); }}>
    {directory.error && <AdminNotice tone="error">{directory.error}</AdminNotice>}
    <ManagedRangeNodes openWithFacts={!connect} nodes={directory.data?.nodes.map(node => ({ ...node, state: null, ip: null }))}
      hostRights={hostRights} hostEndpoint={endpoint} deadline={deadline} classInstance={classInstance} canControl={canControl} isPlatformAdmin={false} request={request}
      endpoint={`${endpoint}/delegated`} scope={JSON.stringify([actorId, workspaceId])} />
  </AdminDialog>;
}
