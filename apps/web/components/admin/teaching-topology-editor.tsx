'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { ContentActivity } from './shared/content-activity';
import { reason, useTheoryRead, type useTheoryRequest } from './theory/workspace';
import { readTopologyGraphDraft } from './range-runtime-graph';
import { RangeInstanceTopologyWorkspace } from './range-instance-topology-workspace';
import { layoutTopology } from './template-editor/topology-flow-layout';
import type { TopologySelection } from './template-editor/topology-flow-types';
import type { TeachingTopologyView } from './teaching-runtime-topology';

type Draft = NonNullable<ReturnType<typeof readTopologyGraphDraft>>;
type Changes = { nodes: { node: string; name: string; moved: boolean; added: boolean }[]; regionsChanged: boolean };
type AddedHost = { id: string; sourceNodeId: string; privateIp: string };
type DraftView = TeachingTopologyView & { addedHosts: AddedHost[]; sourceNodeIds: string[]; draftRevision: number; hasDraft: boolean; changes: Changes; templateRevision?: number | null };
type Request = ReturnType<typeof useTheoryRequest>['request'];

export function TeachingTopologyEditor({ endpoint, request, onClose }: { endpoint: string; request: Request; onClose: () => void }) {
  const draft = useTheoryRead<DraftView>(request, `${endpoint}/draft`);
  return <>{draft.error ? <AdminNotice tone="error" actions={<Button size="sm" variant="outline" onClick={draft.retry}>重新读取</Button>}>{draft.error}</AdminNotice>
    : draft.data ? <Edit key={draft.data.draftRevision} initial={draft.data} endpoint={`${endpoint}/draft`} request={request} onClose={onClose} />
    : <ContentActivity label="正在读取拓扑草稿" />}</>;
}

function Edit({ initial, endpoint, request, onClose }: { initial: DraftView; endpoint: string; request: Request; onClose: () => void }) {
  const [saved, setSaved] = useState(initial);
  const [graph, setGraph] = useState(() => readTopologyGraphDraft(initial.graph)!);
  const [undo, setUndo] = useState<Draft[]>([]), [redo, setRedo] = useState<Draft[]>([]);
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<TopologySelection>({ nodeIds: [], edgeIds: [] });
  const [adding, setAdding] = useState(false), [sourceId, setSourceId] = useState(''), [ip, setIp] = useState(''), [hostName, setHostName] = useState('');
  const [additions, setAdditions] = useState(() => new Map(initial.addedHosts?.map(host => [host.id, host]) ?? []));
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<'apply' | 'discard' | 'copy' | 'sync' | 'close' | null>(null);
  const [preview, setPreview] = useState<{ previewToken: string; changes: Changes } | null>(null);
  const [templateName, setTemplateName] = useState(''), [requestId, setRequestId] = useState('');
  const node = graph?.nodes.find(item => item.id === selection.nodeIds[0]);
  function change(next: Draft) { setUndo([...undo.slice(-19), graph]); setRedo([]); setDirty(true); setGraph(next); setPreview(null); }
  function step(back: boolean) {
    const history = back ? undo : redo, next = history.at(-1);
    if (!next) return;
    setUndo(back ? undo.slice(0,-1) : [...undo, graph]); setRedo(back ? [...redo, graph] : redo.slice(0,-1)); setGraph(next); setDirty(true); setPreview(null);
  }
  function addHost() {
    const source = graph.nodes.find(node => node.id === sourceId);
    if (source?.kind !== 'ecs' || source.nics?.length !== 1 || !hostName.trim() || !ip.trim()) return;
    const id = `host-${createClientUuid()}`, privateIp = ip.trim(), nic = source.nics[0];
    setAdditions(new Map(additions).set(id, { id, sourceNodeId: source.id, privateIp }));
    change({ ...graph, nodes: [...graph.nodes, { ...source, id, label: hostName.trim(), privateIp,
      position: { x: (source.position?.x ?? 0) + 80, y: (source.position?.y ?? 0) + 80 }, nics: [{ ...nic, id: `${id}-nic`, privateIp, secondaryIps: [] }] }],
      edges: [...graph.edges, { id: `link-${id}`, fromNodeId: nic.switchId, toNodeId: id, relationType: 'manual' }] });
    setAdding(false);
  }
  async function act(action: 'save' | 'preview' | 'apply' | 'discard' | 'copy' | 'sync') {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    const version = { expectedDraftRevision: saved.draftRevision };
    try {
      if (action === 'save') {
        const view = await request<DraftView>(`${endpoint}/save`, 'POST', { ...version, graph: { regions: graph.regions ?? [],
          nodes: graph.nodes.map(({ id, label, position }) => ({ ...additions.get(id), id, label, position })) } });
        setSaved({ ...view, templateRevision: initial.templateRevision }); setDirty(false); setUndo([]); setRedo([]); setNotice('草稿已保存');
      } else if (action === 'preview') {
        const current = await request<{ previewToken: string; changes: Changes }>(`${endpoint}/preview`, 'POST', version);
        setPreview(current); setConfirm('apply');
      } else if (action === 'copy' || action === 'sync') {
        const target = await request<{ name: string }>(`${endpoint}/${action}`, 'POST', { ...version, expectedTemplateRevision: saved.templateRevision, name: templateName, requestId });
        setConfirm(null); setNotice(action === 'copy' ? `已另存为「${target.name}」` : `已更新「${target.name}」的原稿`);
        if (action === 'sync') onClose();
      } else {
        await request(`${endpoint}/${action}`, 'POST', { ...version, ...(action === 'apply' ? { previewToken: preview?.previewToken } : {}) });
        if (action === 'apply') { setNotice('已提交拓扑更新，请在作业记录查看执行结果。'); setPreview(null); setSaved({ ...saved, hasDraft: false }); }
        else onClose();
        setConfirm(null);
      }
    } catch (failure) { setError(reason(failure)); }
    finally { setBusy(false); }
  }
  if (!graph) return <AdminNotice tone="error">没有可编辑的部署图。</AdminNotice>;
  return <section className="grid min-w-0 gap-2" aria-label="编辑运行拓扑">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => dirty ? setConfirm('close') : onClose()}>返回运行图</Button>
      {initial.sourceNodeIds?.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => { setSourceId(initial.sourceNodeIds[0]); setIp(''); setHostName(''); setAdding(true); }}>添加主机</Button>}
      <Button size="sm" disabled={busy || !dirty} onClick={() => void act('save')}>保存草稿</Button>
      <Button size="sm" variant="outline" disabled={busy || dirty || !saved.hasDraft} onClick={() => void act('preview')}>预览变更</Button>
      {saved.hasDraft && <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm('discard')}>丢弃草稿</Button>}
      {saved.hasDraft && saved.templateRevision != null && <><Button size="sm" variant="outline" disabled={busy || dirty} onClick={() => { setRequestId(createClientUuid()); setConfirm('copy'); }}>另存为模板</Button>
        <Button size="sm" variant="outline" disabled={busy || dirty} onClick={() => setConfirm('sync')}>写回原稿</Button></>}
    </div>
    {node && <label className="flex items-center gap-2 text-sm">节点名称<Input className="max-w-64" value={node.label} maxLength={160} onChange={event => change({ ...graph, nodes: graph.nodes.map(item => item.id === node.id ? { ...item, label: event.target.value } : item) })} /></label>}
    <RangeInstanceTopologyWorkspace nodes={graph.nodes} edges={graph.edges} regions={graph.regions} editable layoutOnly selection={selection}
      onSelectionChange={setSelection} onRegionsChange={regions => change({ ...graph, regions })} onUndo={() => step(true)} onRedo={() => step(false)}
      onLayoutAll={() => change({ ...graph, nodes: layoutTopology(graph.nodes, graph.edges) })}
      onPositionsCommit={(positions, regions) => { const moved = new Map(positions.map(item => [item.id, item.position])); change({ ...graph, ...(regions ? { regions } : {}), nodes: graph.nodes.map(item => moved.has(item.id) ? { ...item, position: moved.get(item.id) } : item) }); }} />
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {error && !confirm && <AdminNotice tone="error">{error}</AdminNotice>}
    {adding && <AdminDialog open size="compact" title="添加运行主机" onOpenChange={setAdding} footer={<><Button variant="outline" onClick={() => setAdding(false)}>取消</Button><Button disabled={!hostName.trim() || !ip.trim() || !sourceId} onClick={addHost}>加入草稿</Button></>}>
      <div className="grid gap-3 text-sm"><label className="grid gap-1">原题镜像节点<Select value={sourceId} onValueChange={setSourceId}><SelectTrigger aria-label="原题镜像节点"><SelectValue /></SelectTrigger><SelectContent>{initial.sourceNodeIds.map(id => <SelectItem key={id} value={id}>{graph.nodes.find(item => item.id === id)?.label ?? id}</SelectItem>)}</SelectContent></Select></label>
        <label className="grid gap-1">主机名称<Input value={hostName} maxLength={160} onChange={event => setHostName(event.target.value)} /></label><label className="grid gap-1">同网段私网 IP<Input value={ip} onChange={event => setIp(event.target.value)} /></label></div>
    </AdminDialog>}
    {confirm && <AdminDialog open size="compact" title={{ apply: '确认应用拓扑变更', discard: '丢弃运行草稿', copy: '另存为私有模板', sync: '写回拓扑原稿', close: '离开编辑' }[confirm]}
      pending={busy} onOpenChange={open => { if (!open) setConfirm(null); }} footer={<><Button variant="outline" disabled={busy} onClick={() => setConfirm(null)}>取消</Button>
        <Button disabled={busy || confirm === 'copy' && !templateName.trim()} onClick={() => confirm === 'close' ? onClose() : void act(confirm)}>确认</Button></>}>
      {confirm === 'apply' && preview && <div className="grid gap-2 text-sm"><p>草稿版本 {saved.draftRevision}</p>{preview.changes.nodes.map(item => <p key={item.node}>{item.added && '新增主机 · '}{item.node}{item.name !== item.node && ` → ${item.name}`}{item.moved && ' · 位置调整'}</p>)}
        {preview.changes.regionsChanged && <p>区域标注或样式已调整</p>}{!preview.changes.regionsChanged && !preview.changes.nodes.length && <p>草稿与运行图一致。</p>}</div>}
      {confirm === 'copy' && <label className="grid gap-2 text-sm">模板名称<Input value={templateName} onChange={event => setTemplateName(event.target.value)} /></label>}
      {confirm === 'sync' && <p>将当前草稿的拓扑变更写入你拥有的原稿版本 {saved.templateRevision}。</p>}
      {(confirm === 'close' || confirm === 'discard') && <p>{confirm === 'close' ? '离开将丢弃本次未保存的调整。' : '已保存的草稿将被移除。'}</p>}
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
    </AdminDialog>}
  </section>;
}
