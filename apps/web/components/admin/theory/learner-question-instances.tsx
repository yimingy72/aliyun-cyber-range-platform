'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { memo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import styles from './workspace.module.css';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '../shared/status-badge';
import { TeachingInstancePower, type TeachingPowerAction } from '../teaching-instance-power';
import { LearnerEnvironmentLaunch, type LearnerEnvironment } from './learner-environment-launch';
import { ErrorMessage, useTheoryRead, type useTheoryRequest } from './workspace';

type Entry = { ip: string; ports: number[] };
const nodeStates = { running: '运行中', stopped: '已停机', starting: '启动中', stopping: '停机中', unknown: '状态待核对' };
type Node = { id: string; name: string; state: keyof typeof nodeStates; entries: Entry[]; canStart: boolean; canStop: boolean; canReboot: boolean };
type Instance = { id: string; name: string; state: string; version: string; mode?: 'single' | 'range'; action: TeachingPowerAction | null; canReboot?: boolean; canRelease?: boolean; entries?: Entry[]; nodes?: Node[] };

function Entries({ entries }: { entries?: Entry[] }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState(false);
  async function copyIp(ip: string) {
    setCopied(null);
    setError(false);
    try {
      await navigator.clipboard.writeText(ip);
      setCopied(ip);
    } catch {
      setError(true);
    }
  }
  if (!entries?.length) return <span className="text-xs text-muted-foreground">暂无访问地址</span>;
  return <div>
    {entries.map(entry => <dl key={entry.ip} className={styles.entryPair}>
      <div><dt>IP 地址</dt><dd className="flex items-center gap-1">
        <span className="min-w-0">{entry.ip}</span>
        <Button size="icon-sm" variant="ghost" aria-label={`复制 IP 地址 ${entry.ip}`} title={copied === entry.ip ? '已复制 IP 地址' : '复制 IP 地址'}
          onClick={() => void copyIp(entry.ip)}>{copied === entry.ip ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}</Button>
      </dd></div>
      <div><dt>端口</dt><dd>{entry.ports.length ? entry.ports.join('、') : '未配置'}</dd></div>
    </dl>)}
    <span role="status" className={error ? 'text-xs text-destructive' : 'sr-only'}>
      {error ? '复制失败，请手动选中地址复制。' : copied ? `已复制 ${copied}` : ''}
    </span>
  </div>;
}
export const LearnerQuestionInstances = memo(function LearnerQuestionInstances({ endpoint, api }: { endpoint: string; api: ReturnType<typeof useTheoryRequest> }) {
  const { data, error, retry } = useTheoryRead<{ items: Instance[]; environment?: LearnerEnvironment }>(api.request, endpoint, true);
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
      waitingForEntry={data.environment.source === 'ready' && activeInstances.some(row => row.mode !== 'range' && ['pending_create', 'creating', 'running'].includes(row.state) && !row.entries?.length)} />}</div>
    {data.items.length > 0 && <ul aria-label="本题靶机" className={styles.hostGroup}>
      {data.items.map(row => {
        const address = `${endpoint}/${encodeURIComponent(row.id)}`;
        if (row.mode === 'range') return <li key={`${scope}:${row.id}`} className="grid gap-2">
          <div className={styles.rangeTools}><strong className="text-sm">编排节点</strong><StatusBadge status={row.state} />
            <Button type="button" size="sm" variant="ghost" onClick={retry}>核对节点状态</Button>
            <TeachingInstancePower range request={api.request} scope={scope} instanceId={row.id} version={row.version} learnerBase={address} canRelease={row.canRelease} canRecreate={data.environment?.source === 'ready'} onRefresh={retry} />
          </div>
          {!!row.nodes?.length && <ul aria-label="题面节点" className={styles.hostGroup}>
            {row.nodes.map(node => <li key={node.id} aria-label={node.name} className={styles.hostLine}>
              <div className={styles.hostName}><strong className="break-words text-sm">{node.name}</strong><Badge variant="outline">{nodeStates[node.state] ?? nodeStates.unknown}</Badge></div>
              <Entries entries={node.entries} />
              <TeachingInstancePower request={api.request} scope={address + ':' + scope} instanceId={node.id} version={row.version}
                learnerBase={`${address}/nodes/${encodeURIComponent(node.id)}`} node={node} canReboot={node.canReboot} onRefresh={retry} />
            </li>)}
          </ul>}
        </li>;
        return <li key={`${scope}:${row.id}`} className={styles.hostLine}>
          <div className={styles.hostName}><span className="break-all text-sm font-medium">{row.id === generatedSingleId ? '本题靶机' : row.name}</span>
          <StatusBadge status={row.state === 'stopped_standard' ? 'power_stopped_standard' : row.state} /></div><Entries entries={row.entries} />
          <TeachingInstancePower request={api.request} scope={scope} instanceId={row.id} version={row.version}
            action={row.action} canReboot={row.canReboot} canRelease={row.canRelease} canRecreate={data.environment?.source === 'ready'} learnerBase={address} onRefresh={retry} />
        </li>;
      })}
    </ul>}
  </section>;
});
