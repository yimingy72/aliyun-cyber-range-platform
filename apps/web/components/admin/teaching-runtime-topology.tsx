'use client';

import dynamic from 'next/dynamic';
import { Button } from '@/components/ui/button';
import { AdminDataTable, AdminDataTableCell, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { reason, type useTheoryRequest } from './theory/workspace';
import { useMemo, useState } from 'react';
import { TableRow } from '@/components/ui/table';
import { RangeInstanceTopologyWorkspace } from './range-instance-topology-workspace';
import { readTopologyGraphDraft } from './range-runtime-graph';
import { ContentActivity } from './shared/content-activity';
import styles from './teaching-instances-screen.module.css';

export type TeachingTopologyView = {
  graph: Record<string, unknown>;
  dns: { nodeId?: string; policyHash?: string; node: string; nic: string; expected: string[]; actual: string[] | null; checkedAt: string | null;
    status: 'matched' | 'different' | 'unverified' | 'invalid' }[];
};

const labels = { matched: '一致', different: '有差异', unverified: '待核验', invalid: '配置待核对' };
function dnsColumns(manage: boolean): readonly AdminDataColumn[] {
  if (manage) {
    return [
      { id: 'node', label: '节点 / 网卡', priority: 'primary', width: '24%', minWidth: '9rem', align: 'left' },
      { id: 'expected', label: '配置 DNS', priority: 'secondary', width: '23%', minWidth: '8.5rem', align: 'left' },
      { id: 'actual', label: '实测 DNS', priority: 'secondary', width: '23%', minWidth: '8.5rem', align: 'left' },
      { id: 'status', label: '核对结果', priority: 'primary', width: '12%', minWidth: '5.5rem', align: 'left' },
      { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '8rem', align: 'left' },
    ];
  }
  return [
    { id: 'node', label: '节点 / 网卡', priority: 'primary', width: '28%', minWidth: '9rem', align: 'left' },
    { id: 'expected', label: '配置 DNS', priority: 'secondary', width: '29%', minWidth: '8.5rem', align: 'left' },
    { id: 'actual', label: '实测 DNS', priority: 'secondary', width: '29%', minWidth: '8.5rem', align: 'left' },
    { id: 'status', label: '核对结果', priority: 'primary', width: '14%', minWidth: '5.5rem', align: 'left' },
  ];
}

const Editor = dynamic(() => import('./teaching-topology-editor').then(module => module.TeachingTopologyEditor));
export function TeachingRuntimeTopology({ data, manage }: { data?: TeachingTopologyView | null; manage?: { endpoint: string; request: ReturnType<typeof useTheoryRequest>['request']; refresh: () => void } }) {
  const [editing, setEditing] = useState(false);
  const [dnsAction, setDnsAction] = useState<{ action: 'apply' | 'verify'; row: TeachingTopologyView['dns'][number] } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const graph = useMemo(() => readTopologyGraphDraft(data?.graph), [data?.graph]);
  if (!data) return <ContentActivity label="正在读取运行拓扑" />;
  if (editing && manage) return <Editor endpoint={`${manage.endpoint}/topology`} request={manage.request} onClose={() => { setEditing(false); manage.refresh(); }} />;
  return <section aria-label="运行拓扑" className={`${styles.topology} grid min-w-0 gap-3`}>
    {manage && <div><Button size="sm" variant="outline" onClick={() => setEditing(true)}>编辑运行拓扑</Button></div>}
    {graph?.nodes.length
      ? <RangeInstanceTopologyWorkspace nodes={graph.nodes} edges={graph.edges} regions={graph.regions} editable={false} />
      : <div className="flex min-h-[12rem] flex-1 flex-col items-center justify-center rounded-[var(--radius)] border border-dashed border-border/80 bg-muted/20 p-6 text-center text-sm text-muted-foreground">暂无已部署的拓扑。</div>}
    {data.dns.length > 0 && <section className="grid min-w-0 gap-2" aria-label="DNS 核对记录">
      <h3 className="text-sm font-semibold">DNS 核对记录</h3>
      <AdminDataTable label="DNS 配置与实测" columns={dnsColumns(Boolean(manage))}>{tableColumns => data.dns.map((row, index) => <TableRow key={`${row.node}/${row.nic}/${index}`}>{tableColumns.map(column => <AdminDataTableCell key={column.id} column={column} className={column.id === 'expected' || column.id === 'actual' ? 'font-mono whitespace-normal wrap-anywhere' : column.id === 'node' ? 'whitespace-normal wrap-anywhere' : undefined} title={column.id === 'status' && row.checkedAt ? new Date(row.checkedAt).toLocaleString('zh-CN') : undefined}>
        {column.id === 'node' ? `${row.node}${row.nic ? ` / ${row.nic}` : ''}`
        : column.id === 'expected' ? row.expected.join('、') || '—'
        : column.id === 'actual' ? (row.actual === null ? '—' : row.actual.join('、') || '无')
        : column.id === 'status' ? labels[row.status]
        : row.nodeId && row.policyHash && !data.dns.slice(0, index).some(item => item.nodeId === row.nodeId) ? <div className="flex gap-1">
          <Button size="xs" variant="outline" onClick={() => { setError(''); setDnsAction({ action: 'verify', row }); }}>核验</Button>
          <Button size="xs" variant="outline" onClick={() => { setError(''); setDnsAction({ action: 'apply', row }); }}>重新应用</Button>
        </div> : null}
      </AdminDataTableCell>)}</TableRow>)}</AdminDataTable>
    </section>}
    {dnsAction && manage && <AdminDialog open size="compact" title={dnsAction.action === 'apply' ? '重新应用已部署 DNS' : '核验节点 DNS'} pending={busy}
      onOpenChange={open => { if (!open) setDnsAction(null); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setDnsAction(null)}>取消</Button>
        <Button disabled={busy} onClick={async () => { setBusy(true); setError(''); try {
          const result = await manage.request<{ status: string }>(`${manage.endpoint}/nodes/${encodeURIComponent(dnsAction.row.nodeId!)}/dns/${dnsAction.action}`, 'POST', { policyHash: dnsAction.row.policyHash });
          if (result.status !== 'verified') setError('未取得一致的 DNS 核验结果。'); else { setDnsAction(null); manage.refresh(); }
        } catch (failure) { setError(reason(failure)); } finally { setBusy(false); } }}>确认</Button></>}>
      <p>{dnsAction.row.node} · {dnsAction.row.expected.join('、')}</p>{error && <AdminNotice tone="error">{error}</AdminNotice>}
    </AdminDialog>}
  </section>;
}
