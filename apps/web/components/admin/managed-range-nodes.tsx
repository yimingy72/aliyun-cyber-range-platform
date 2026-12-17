'use client';

import dynamic from 'next/dynamic';
import type { ClassHostRights } from './class-host-access';

import { useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AdminNotice } from './shared/admin-notice';
import { TeachingInstancePower } from './teaching-instance-power';
import { teachingErrorMessage } from './teaching-workspace-scope';
import { useTheoryRead, type useTheoryRequest } from './theory/workspace';
import { PlatformMappedEntryCell, isPlatformPortMappingMode } from './shared/platform-port-mappings';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';

const ClassHostDialog = dynamic(() => import('./class-host-access').then(module => module.ClassHostDialog));
const Recovery = dynamic(() => import('./teaching-environment-recovery').then(module => module.TeachingEnvironmentRecovery));
const TeachingNodeDirectory = dynamic(() => import('./range-instance-node-directory').then(module => module.RangeInstanceNodeDirectory));
const nodeStates: Record<string, string> = { running: '运行中', stopped: '已停机', starting: '开机中', stopping: '停机中', destroyed: '已回收' };
const nodePowerLabels = { start: '开机', stop: '停机', reboot: '重启' };
type NodePowerAction = keyof typeof nodePowerLabels;
export type InstanceNode = {
  id: string;
  label: string;
  state: string | null;
  ip: string | null;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
};
type NodePowerView = {
  version: string;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  nodes: {
    id: string;
    name?: string;
    state: string;
    ip?: string | null;
    targetAccessMode?: OpenStackTargetAccessMode;
    platformPortMappings?: PlatformAccessEntry[];
    canStart: boolean;
    canStop: boolean;
    canReboot: boolean;
    operation: { action: NodePowerAction; requestId: string; status: 'needs_review' } | null;
  }[];
};

export function ManagedRangeNodes({ nodes, endpoint, request, canControl, resetDeadline, scope, isPlatformAdmin, openWithFacts = false, classInstance = true, hostRights, hostEndpoint = endpoint, deadline, targetAccessMode, platformPortMappings }: {
  nodes?: InstanceNode[]; endpoint: string; request: ReturnType<typeof useTheoryRequest>['request'];
  canControl: boolean; resetDeadline?: string; scope: string; isPlatformAdmin: boolean; openWithFacts?: boolean; classInstance?: boolean;
  hostRights?: ClassHostRights; hostEndpoint?: string; deadline?: string | null;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
}) {
  const [host, setHost] = useState<InstanceNode | null>(null);
  const connect = hostRights && (hostRights.credentials || hostRights.vnc);
  const [resetNode, setResetNode] = useState<InstanceNode | null>(null);
  const [observe, setObserve] = useState(openWithFacts);
  const [selection, setSelection] = useState<{ node: NodePowerView['nodes'][number]; version: string; action?: NodePowerAction } | null>(null);
  const live = useTheoryRead<NodePowerView>(request, observe && canControl ? `${endpoint}/node-power` : null, true);
  const rangeUsePortMapping =
    targetAccessMode === 'platform_port_mapping' ||
    isPlatformPortMappingMode(live.data) ||
    (nodes ?? []).some((node) => isPlatformPortMappingMode(node));
  const displayed: InstanceNode[] | undefined =
    nodes ??
    (openWithFacts && live.data
      ? live.data.nodes.map(node => {
          const nodeMode = node.targetAccessMode ?? live.data?.targetAccessMode ?? targetAccessMode;
          const hideRaw = nodeMode === 'platform_port_mapping' || rangeUsePortMapping;
          return {
            id: node.id,
            label: node.name || node.id,
            state: node.state,
            ip: hideRaw ? null : (node.ip ?? null),
            ...(nodeMode ? { targetAccessMode: nodeMode } : {}),
            ...(node.platformPortMappings?.length ? { platformPortMappings: node.platformPortMappings } : {}),
          };
        })
      : undefined);
  const displayedById = new Map(displayed?.map(node => [node.id, node]));
  const current = new Map(live.data?.nodes.map(node => [node.id, node]));
  const allRangeMappings =
    live.data?.platformPortMappings?.length
      ? live.data.platformPortMappings
      : (platformPortMappings ?? []);
  const matchedNodeMappingIds = new Set(
    (displayed ?? []).flatMap((node) => {
      const liveNode = current.get(node.id);
      const entries = liveNode?.platformPortMappings?.length ? liveNode.platformPortMappings : (node.platformPortMappings ?? []);
      return entries.map((entry) => entry.id);
    }),
  );
  const sharedRangeMappings = rangeUsePortMapping
    ? allRangeMappings.filter((entry) => !matchedNodeMappingIds.has(entry.id))
    : [];
  const selected = selection?.node;
  const available = selection && live.data?.version === selection.version && !live.error && current.get(selection.node.id);
  const selectedName = selected && displayedById.get(selected.id)?.label;
  function closeNode() {
    if (selected) document.getElementById(`teaching-node-actions-${selected.id}`)?.focus({ preventScroll: true });
    setSelection(null);
  }
  return <div className="grid gap-2">
    {canControl && displayed?.length ? <div className="flex justify-end">
      <Button size="sm" variant="outline" disabled={observe && !live.data && !live.error}
        onClick={() => { if (observe) live.retry(); else setObserve(true); }}>
        {observe && !live.data && !live.error ? '核对中…' : '核对节点状态'}
      </Button>
    </div> : null}
    {live.error && <AdminNotice tone="error">{teachingErrorMessage(live.error, isPlatformAdmin)}</AdminNotice>}
    {sharedRangeMappings.length > 0 ? (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-border bg-muted/20 px-3 py-2 text-xs">
        <span className="font-medium text-muted-foreground">平台映射入口</span>
        <PlatformMappedEntryCell entries={sharedRangeMappings} showAll />
      </div>
    ) : null}
    <TeachingNodeDirectory compact allowActions={false} allowCredentials={false} isLoading={!displayed && !live.error}
      nodes={(displayed ?? []).map(node => {
        const liveNode = current.get(node.id);
        const state = liveNode?.state ?? node.state;
        const hideRaw = rangeUsePortMapping || isPlatformPortMappingMode(node) || isPlatformPortMappingMode(liveNode);
        const ip = hideRaw ? null : (liveNode ? liveNode.ip : node.ip);
        const mappedEntries = liveNode?.platformPortMappings?.length
          ? liveNode.platformPortMappings
          : node.platformPortMappings;
        return {
          id: node.id,
          label: node.label,
          kind: 'ecs',
          statusLabel: state && nodeStates[state] || '待核验',
          publicEntry: !hideRaw && ip ? { address: ip, ports: [] } : undefined,
          ...(hideRaw ? { hideRawPublicEntry: true } : {}),
          ...(mappedEntries?.length ? { mappedEntries } : {}),
        };
      })}
      renderActions={connect || resetDeadline || (canControl && live.data && !live.error) ? nodeId => {
        const node = current.get(nodeId);
        const choices: NodePowerAction[] = [];
        if (!node && !resetDeadline && !connect) return null;
        if (node?.canStart) choices.push('start');
        if (node?.canStop) choices.push('stop');
        if (node?.canReboot) choices.push('reboot');
        if (!choices.length && !node?.operation && !resetDeadline && !connect) return null;
        const version = live.data?.version ?? '';
        const candidate = displayedById.get(nodeId);
        return <DropdownMenu><DropdownMenuTrigger asChild>
          <Button id={`teaching-node-actions-${nodeId}`} type="button" variant="outline" size="icon-xs"
            aria-label={`节点操作 ${candidate?.label ?? nodeId}`}><MoreHorizontal /></Button>
        </DropdownMenuTrigger><DropdownMenuContent align="start">
          {connect && candidate && <DropdownMenuItem onSelect={() => setHost(candidate)}>连接靶机</DropdownMenuItem>}
          {choices.map(action => <DropdownMenuItem key={action} onSelect={() => node && setSelection({ node, version, action })}>{nodePowerLabels[action]}</DropdownMenuItem>)}
          {resetDeadline && candidate && <DropdownMenuItem onSelect={() => setResetNode(candidate)}>重置系统盘</DropdownMenuItem>}
          {node?.operation && <DropdownMenuItem onSelect={() => setSelection({ node, version })}>核对原请求</DropdownMenuItem>}
        </DropdownMenuContent></DropdownMenu>;
      } : undefined} />
    {connect && host && <ClassHostDialog key={`${scope}:${hostEndpoint}:${host.id}`} {...hostRights} endpoint={hostEndpoint} name={host.label}
      request={request} nodeId={host.id} deadline={deadline} returnFocusId={`teaching-node-actions-${host.id}`} onClose={() => setHost(null)} />}
    {resetNode && resetDeadline && <Recovery name={resetNode.label} endpoint={endpoint} deadline={resetDeadline} context={{ kind: 'reset', nodeId: resetNode.id }}
      returnFocusId={`teaching-node-actions-${resetNode.id}`} request={request} onClose={() => setResetNode(null)} />}
    {canControl && selection && selected && <section className="grid gap-2 rounded border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{selectedName ?? selected.id}</h3>
        <Button size="sm" variant="ghost" onClick={closeNode}>关闭节点操作</Button>
      </div>
      <TeachingInstancePower key={`${selected.id}:${selection.version}:${selection.action ?? 'receipt'}`} request={request} version={selection.version}
        instanceId={selected.id} scope={`${scope}:${endpoint}`} node={{ canStart: Boolean(available && available.canStart),
          canStop: Boolean(available && available.canStop) }} canReboot={Boolean(available && available.canReboot)}
        managedInstance={{ kind: 'node', endpoint: `${endpoint}/nodes/${encodeURIComponent(selected.id)}`, classInstance,
          operation: selected.operation, initialAction: selection.action }}
        onCancel={closeNode} onRefresh={live.retry} />
    </section>}
  </div>;
}

