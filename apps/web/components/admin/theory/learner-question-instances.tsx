'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { memo, useState } from 'react';
import { Check, Copy, ExternalLink, Monitor, Terminal } from 'lucide-react';
import styles from './workspace.module.css';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  issueOpenStackContainerProxySession,
  resolveSameOriginContainerProxyUrl,
} from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { ContainerExecTerminalDialog } from '../container-exec-terminal-dialog';
import { VmVncDialog } from '../vm-vnc-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { StatusBadge } from '../shared/status-badge';
import { TeachingInstancePower, type TeachingPowerAction } from '../teaching-instance-power';
import { useAdminSession } from '../use-admin-session';
import { LearnerEnvironmentLaunch, type LearnerEnvironment } from './learner-environment-launch';
import { ErrorMessage, useTheoryRead, type useTheoryRequest } from './workspace';
import { isPlatformPortMappingMode } from '../shared/platform-port-mappings';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';

type Entry = { ip: string; ports: number[] };
const nodeStates = { running: '运行中', stopped: '已停机', starting: '启动中', stopping: '停机中', unknown: '状态待核对' };
type Node = {
  id: string;
  name: string;
  state: keyof typeof nodeStates;
  kind?: 'vm' | 'container';
  accessMode?: OpenStackTargetAccessMode;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  entries: Entry[];
  canStart: boolean;
  canStop: boolean;
  canReboot: boolean;
  canOpenVnc?: boolean;
  vncUrl?: string | null;
  canExecTerminal?: boolean;
  httpProxyEnabled?: boolean;
  proxyPath?: string | null;
};
type Instance = {
  id: string;
  name: string;
  state: string;
  version: string;
  mode?: 'single' | 'range';
  kind?: 'vm' | 'container';
  accessMode?: OpenStackTargetAccessMode;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  action: TeachingPowerAction | null;
  canReboot?: boolean;
  canRelease?: boolean;
  canOpenVnc?: boolean;
  vncUrl?: string | null;
  canExecTerminal?: boolean;
  httpProxyEnabled?: boolean;
  proxyPath?: string | null;
  entries?: Entry[];
  nodes?: Node[];
};

function Entries({
  entries,
  platformPortMappings,
  usePlatformPortMapping = false,
}: {
  entries?: Entry[];
  platformPortMappings?: PlatformAccessEntry[];
  usePlatformPortMapping?: boolean;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState(false);
  async function copyAddress(value: string) {
    setCopied(null);
    setError(false);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      setError(true);
    }
  }
  if (usePlatformPortMapping) {
    const mappings = platformPortMappings ?? [];
    if (!mappings.length) return <span className="text-xs text-muted-foreground">暂无映射入口</span>;
    return <div>
      {mappings.map((mapping) => {
        const displayLabel = mapping.label?.trim() || (mapping.resourceType === 'range_dnat' ? 'Web/DNAT' : `TCP :${mapping.targetPort}`);
        return <dl key={mapping.id} className={styles.entryPair}>
          <div><dt>{displayLabel}</dt><dd className="flex items-center gap-1 font-mono">
            <span className="min-w-0">{mapping.accessAddress}</span>
            <Button size="icon-sm" variant="ghost" aria-label={`复制访问入口 ${mapping.accessAddress}`} title={copied === mapping.accessAddress ? '已复制访问入口' : '复制访问入口'}
              onClick={() => void copyAddress(mapping.accessAddress)}>{copied === mapping.accessAddress ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}</Button>
          </dd></div>
        </dl>;
      })}
      <span role="status" className={error ? 'text-xs text-destructive' : 'sr-only'}>
        {error ? '复制失败，请手动选中地址复制。' : copied ? `已复制 ${copied}` : ''}
      </span>
    </div>;
  }
  if (!entries?.length) return <span className="text-xs text-muted-foreground">暂无访问地址</span>;
  return <div>
    {entries.map(entry => <dl key={entry.ip} className={styles.entryPair}>
      <div><dt>IP 地址</dt><dd className="flex items-center gap-1">
        <span className="min-w-0">{entry.ip}</span>
        <Button size="icon-sm" variant="ghost" aria-label={`复制 IP 地址 ${entry.ip}`} title={copied === entry.ip ? '已复制 IP 地址' : '复制 IP 地址'}
          onClick={() => void copyAddress(entry.ip)}>{copied === entry.ip ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}</Button>
      </dd></div>
      <div><dt>端口</dt><dd>{entry.ports.length ? entry.ports.join('、') : '未配置'}</dd></div>
    </dl>)}
    <span role="status" className={error ? 'text-xs text-destructive' : 'sr-only'}>
      {error ? '复制失败，请手动选中地址复制。' : copied ? `已复制 ${copied}` : ''}
    </span>
  </div>;
}
export const LearnerQuestionInstances = memo(function LearnerQuestionInstances({ endpoint, api }: { endpoint: string; api: ReturnType<typeof useTheoryRequest> }) {
  const session = useAdminSession();
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const { data, error, retry } = useTheoryRead<{ items: Instance[]; environment?: LearnerEnvironment }>(api.request, endpoint, true);
  const [accessError, setAccessError] = useState('');
  const [busyAccessKey, setBusyAccessKey] = useState<string | null>(null);
  const [terminalTarget, setTerminalTarget] = useState<{ instanceId: string; nodeKey?: string; label: string } | null>(null);
  const [vncTarget, setVncTarget] = useState<{
    key: string;
    label: string;
    endpoint: string;
    directUrl?: string | null;
    returnFocusId?: string;
  } | null>(null);

  function handleOpenVnc(
    key: string,
    label: string,
    vncEndpoint: string,
    directUrl?: string | null,
    returnFocusId?: string,
  ) {
    setAccessError('');
    setVncTarget({ key, label, endpoint: vncEndpoint, directUrl, returnFocusId });
  }

  async function handleOpenContainerProxy(key: string, instanceId: string, nodeId?: string) {
    if (!session.token) return;
    setBusyAccessKey(key);
    setAccessError('');
    try {
      const proxySession = await issueOpenStackContainerProxySession(
        apiBaseUrl,
        session.token,
        instanceId,
        `/learner/instances/${encodeURIComponent(instanceId)}/containers/proxy-session`,
        nodeId ? { nodeId, nodeKey: nodeId } : undefined,
      );
      const targetUrl = resolveSameOriginContainerProxyUrl(proxySession.proxyPath);
      if (!targetUrl) {
        throw new Error('容器访问路径无效，请刷新页面后重试。');
      }
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } catch (failure) {
      setAccessError(failure instanceof Error ? failure.message : '打开容器服务失败，请稍后重试。');
    } finally {
      setBusyAccessKey(null);
    }
  }

  if (error) return <ErrorMessage message={error} retry={retry} />;
  if (!data) return <ContentActivity label="正在读取本题环境" />;
  if (!data.items.length && (!data.environment || data.environment.source === 'none')) return null;
  const activeInstances = data.items.filter(row => row.state !== 'destroyed');
  const single = activeInstances.length === 1 ? activeInstances[0] : data.items.length === 1 ? data.items[0] : null;
  const generatedSingleId = single && data.environment && data.environment.source !== 'none' && /^training-[0-9a-f]{8}-[0-9a-f]{3}$/.test(single.name) ? single.id : null;
  const scope = `${api.source}:${endpoint}`;
  return <section aria-label="本题环境" className={styles.environment}>
    <div className={styles.envTools}><h3>本题环境</h3>
    {data.environment && <LearnerEnvironmentLaunch key={scope} endpoint={endpoint} scope={scope} request={api.request} refresh={retry} environment={data.environment} hasInstance={activeInstances.length > 0}
      waitingForEntry={data.environment.source === 'ready' && activeInstances.some(row => row.mode !== 'range' && ['pending_create', 'creating', 'running'].includes(row.state) && !row.entries?.length && !row.platformPortMappings?.length)} />}</div>
    {accessError ? <AdminNotice tone="error">{accessError}</AdminNotice> : null}
    {data.items.length > 0 && <ul aria-label="本题靶机" className={styles.hostGroup}>
      {data.items.map(row => {
        const address = `${endpoint}/${encodeURIComponent(row.id)}`;
        if (row.mode === 'range') {
          const rangeUsePortMapping = isPlatformPortMappingMode(row);
          const matchedNodeMappingIds = new Set(
            (row.nodes ?? []).flatMap((node) => (node.platformPortMappings ?? []).map((m) => m.id)),
          );
          const sharedRangeMappings = rangeUsePortMapping
            ? (row.platformPortMappings ?? []).filter((m) => !matchedNodeMappingIds.has(m.id))
            : [];
          return <li key={`${scope}:${row.id}`} className="grid gap-2">
          <div className={styles.rangeTools}><strong className="text-sm">编排节点</strong><StatusBadge status={row.state} />
            <Button type="button" size="sm" variant="ghost" onClick={retry}>核对节点状态</Button>
            <TeachingInstancePower range request={api.request} scope={scope} instanceId={row.id} version={row.version} learnerBase={address} canRelease={row.canRelease} canRecreate={data.environment?.source === 'ready'} onRefresh={retry} />
          </div>
          {sharedRangeMappings.length > 0 ? (
            <div className={styles.hostLine}>
              <div className={styles.hostName}>
                <strong className="text-sm">平台映射入口</strong>
              </div>
              <Entries platformPortMappings={sharedRangeMappings} usePlatformPortMapping />
            </div>
          ) : null}
          {!!row.nodes?.length && <ul aria-label="题面节点" className={styles.hostGroup}>
            {row.nodes.map(node => {
              const isContainerNode = node.kind === 'container' || Boolean(node.canExecTerminal);
              const isRunningNode = node.state === 'running';
              const nodeAccessKey = `${row.id}:${node.id}`;
              const nodeUsePortMapping = rangeUsePortMapping || isPlatformPortMappingMode(node);
              return <li key={node.id} aria-label={node.name} className={styles.hostLine}>
                <div className={styles.hostName}>
                  <strong className="break-words text-sm">{node.name}</strong>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {node.state === 'running' ? <StatusBadge status="running" /> : <Badge variant="outline" data-status={node.state}>{nodeStates[node.state] ?? nodeStates.unknown}</Badge>}
                    {isContainerNode ? <Badge variant="secondary">容器</Badge> : null}
                  </div>
                </div>
                <Entries entries={node.entries} platformPortMappings={node.platformPortMappings} usePlatformPortMapping={nodeUsePortMapping} />
                <div className="flex flex-wrap items-center gap-1.5">
                  {!isContainerNode && isRunningNode && (node.canOpenVnc || node.vncUrl) ? (
                    <Button id={`learner-vnc-${nodeAccessKey}`} type="button" size="sm" variant="outline"
                      onClick={() => handleOpenVnc(nodeAccessKey, node.name, `/learner/instances/${encodeURIComponent(row.id)}/nodes/${encodeURIComponent(node.id)}/open-vnc`, node.vncUrl, `learner-vnc-${nodeAccessKey}`)}>
                      <Monitor aria-hidden="true" className="size-3.5" />打开 VNC
                    </Button>
                  ) : null}
                  {isContainerNode && isRunningNode && (node.httpProxyEnabled || node.proxyPath) ? (
                    <Button type="button" size="sm" variant="outline" disabled={busyAccessKey === nodeAccessKey}
                      onClick={() => void handleOpenContainerProxy(nodeAccessKey, row.id, node.id)}>
                      <ExternalLink aria-hidden="true" className="size-3.5" />访问服务
                    </Button>
                  ) : null}
                  {isContainerNode && isRunningNode && node.canExecTerminal ? (
                    <Button type="button" size="sm" variant="outline"
                      onClick={() => setTerminalTarget({ instanceId: row.id, nodeKey: node.id, label: node.name })}>
                      <Terminal aria-hidden="true" className="size-3.5" />终端
                    </Button>
                  ) : null}
                  <TeachingInstancePower request={api.request} scope={address + ':' + scope} instanceId={node.id} version={row.version}
                    learnerBase={`${address}/nodes/${encodeURIComponent(node.id)}`} node={node} canReboot={node.canReboot} onRefresh={retry} />
                </div>
              </li>;
            })}
          </ul>}
        </li>;
        }
        const isContainerInstance = row.kind === 'container' || Boolean(row.canExecTerminal);
        const isRunningInstance = row.state === 'running' || row.state === 'active';
        const displayName = row.id === generatedSingleId ? '本题靶机' : row.name;
        const singleUsePortMapping = isPlatformPortMappingMode(row);
        return <li key={`${scope}:${row.id}`} className={styles.hostLine}>
          <div className={styles.hostName}>
            <span className="break-all text-sm font-medium">{displayName}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge status={row.state === 'stopped_standard' ? 'power_stopped_standard' : row.state} />
              {isContainerInstance ? <Badge variant="secondary">容器</Badge> : null}
            </div>
          </div>
          <Entries entries={row.entries} platformPortMappings={row.platformPortMappings} usePlatformPortMapping={singleUsePortMapping} />
          <div className="flex flex-wrap items-center gap-1.5">
            {!isContainerInstance && isRunningInstance && (row.canOpenVnc || row.vncUrl) ? (
              <Button id={`learner-vnc-${row.id}`} type="button" size="sm" variant="outline"
                onClick={() => handleOpenVnc(row.id, displayName, `/learner/instances/${encodeURIComponent(row.id)}/open-vnc`, row.vncUrl, `learner-vnc-${row.id}`)}>
                <Monitor aria-hidden="true" className="size-3.5" />打开 VNC
              </Button>
            ) : null}
            {isContainerInstance && isRunningInstance && (row.httpProxyEnabled || row.proxyPath) ? (
              <Button type="button" size="sm" variant="outline" disabled={busyAccessKey === row.id}
                onClick={() => void handleOpenContainerProxy(row.id, row.id)}>
                <ExternalLink aria-hidden="true" className="size-3.5" />访问服务
              </Button>
            ) : null}
            {isContainerInstance && isRunningInstance && row.canExecTerminal ? (
              <Button type="button" size="sm" variant="outline"
                onClick={() => setTerminalTarget({ instanceId: row.id, label: displayName })}>
                <Terminal aria-hidden="true" className="size-3.5" />终端
              </Button>
            ) : null}
            <TeachingInstancePower request={api.request} scope={scope} instanceId={row.id} version={row.version}
              action={row.action} canReboot={row.canReboot} canRelease={row.canRelease} canRecreate={data.environment?.source === 'ready'} learnerBase={address} onRefresh={retry} />
          </div>
        </li>;
      })}
    </ul>}
    {terminalTarget && session.token ? (
      <ContainerExecTerminalDialog
        apiBaseUrl={apiBaseUrl}
        token={session.token}
        instanceId={terminalTarget.instanceId}
        nodeKey={terminalTarget.nodeKey}
        containerLabel={terminalTarget.label}
        execTokenPath={`/learner/instances/${encodeURIComponent(terminalTarget.instanceId)}/containers/exec-token`}
        open
        onOpenChange={open => { if (!open) setTerminalTarget(null); }}
      />
    ) : null}
    {vncTarget ? (() => {
      const directUrl = vncTarget.directUrl?.trim() || null;
      return (
        <VmVncDialog
          key={`${scope}:${vncTarget.key}`}
          open
          title={vncTarget.label}
          apiBaseUrl={apiBaseUrl}
          initialUrl={directUrl}
          deadline={data.environment?.deadline}
          returnFocusId={vncTarget.returnFocusId}
          loadUrl={directUrl ? undefined : async (signal) => {
            const result = await api.request<{ vncUrl?: string | null; webTerminalUrl?: string | null }>(vncTarget.endpoint, 'POST', {}, signal);
            return result.vncUrl ?? result.webTerminalUrl ?? null;
          }}
          onOpenChange={open => { if (!open) setVncTarget(null); }}
        />
      );
    })() : null}
  </section>;
});
