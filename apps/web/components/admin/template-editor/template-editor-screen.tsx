'use client';

import './topology-workbench.css';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  nextAvailableGraphId,
  readTopologyRegions,
  topologyRegionFields,
  type TopologyRegion,
} from '@aliyun-cyber-range/scenario-runtime';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { canUseRangePermission } from '@/lib/admin-modules';
import {
  createRangeTemplate,
  fetchRangeTemplateById,
  shareRangeTemplate,
  validateAndSaveRangeTemplate,
} from '../../../lib/admin-api';
import { readAdminSession } from '../../../lib/admin-auth-storage';
import { useAdminScreenCache } from '../../../lib/admin-screen-cache';
import type { RangeTemplate } from '../../../lib/admin-types';
import { readCloudWorkspaceSelection, workspaceStorageKey } from '../../../lib/cloud-workspace-selection';
import type { ScenarioGraphDraft, SwitchTemplateNode, TemplateNode } from '../../../lib/scenario-graph';
import { nextAvailableSwitchCidr, normalizeManualEdgePair, reconcileHostNicConnections, validateManualEdge } from '../../../lib/scenario-graph-linking';
import { ReadAdminRouteQuery, useAdminPageIsVisible, type AdminRouteQuery } from '../admin-page-cache';
import { useCloudWorkspace } from '../cloud-workspace-provider';
import { AdminNotice, type AdminNoticeTone } from '../shared/admin-notice';
import { AdminRouteLink, useAdminRouter } from '../shared/admin-route-link';
import { AdminRoutePlaceholder } from '../shared/content-activity';
import { WorkbenchResourceContext, workbenchReturnHref } from '../shared/workbench-resource-context';
import { useAdminSession } from '../use-admin-session';
import { useUnsavedChanges } from '../use-unsaved-changes';
import {
  applyEconomyInstanceType,
  buildValidatedTemplatePayload,
  NEW_TEMPLATE_SESSION_KEY,
  readEdgesFromTemplate,
  readEdgesFromTopologyGraph,
  readInitialTemplate,
  readInvalidCustomPasswordMessage,
  readNodesFromTemplate,
  readNodesFromTopologyGraph,
  readPersistedTopologyGraphSignature,
  readPersistTopologyErrorMessage,
  readPublishErrorMessage,
  readResolvedTopologyGraph,
  readTemplateTopologyGraph,
  readTopologyCacheKey,
  readViewportFromTemplate,
  removeTopologyGraphCache,
  SCENARIO_GRAPH_SCHEMA_VERSION,
  templateProvider,
  writeTopologyGraphToCache,
  type TemplateEdge,
} from './topology-draft-helpers';
import { readTopologyViewport, writeTopologyViewport } from './topology-flow-adapter';
import {
  createTopologyHistory,
  pushTopologySnapshot,
  readTopologyGraphSignature,
  redoTopology,
  undoTopology,
  type TopologyHistory,
} from './topology-flow-history';
import { layoutTopology, type TopologyLayoutSize } from './topology-flow-layout';
import { clearTopologyObjects, hasSameTopologySelection, type TopologySelection, type TopologySnapshot, type TopologyViewport } from './topology-flow-types';
import {
  cleanupEdgeReferencesAfterDeletion,
  cleanupNodeReferencesAfterDeletion,
  createDefaultEcsNode,
  createDefaultSwitchNode,
  createNodePosition,
  readDefaultNodeLabel,
  syncHostNicsWithLinkedSwitch,
} from './topology-graph-mutations';
import { NodePropertyTrigger, useNodePropertyPanel } from './topology-property-panel-shell';
import { useLinkedSwitchIdsByHostId, useTopologyCloudResources } from './use-topology-workbench';

export type { TemplateEdge } from './topology-draft-helpers';

type TemplateEditorScreenProps = { templateId?: string; apiBaseUrl?: string; template?: RangeTemplate };

const TemplatePropertyPanel = dynamic(
  () => import('./template-property-panel').then(({ TemplatePropertyPanel: Component }) => Component),
  {
    ssr: false,
    loading: () => (
      <aside className="template-editor-panel template-property-panel">
        <div className="admin-section-header template-property-panel-header"><h2>属性面板</h2></div>
        <div className="template-property-shell"><div className="template-property-placeholder"><strong>选择节点后配置</strong></div></div>
      </aside>
    ),
  },
);

const TopologyFlowCanvas = dynamic(
  () => import('./topology-flow-canvas').then(({ TopologyFlowCanvas: Component }) => Component),
  {
    ssr: false,
    loading: () => (
      <div className="topology-canvas-shell flex min-h-[24rem] items-center justify-center">
        <AdminRoutePlaceholder label="正在加载拓扑画布" />
      </div>
    ),
  },
);

export function TemplateEditorScreen(props: TemplateEditorScreenProps) {
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const scope = JSON.stringify([props.templateId, workspace?.id, session.profile?.id, session.profile?.role, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.isReadOnly, session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants]);
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId });
  const template = !canWrite && props.template ? { ...props.template, canManage: false } : props.template;
  return <ReadAdminRouteQuery>{(query) => <TemplateEditorScreenContent {...props} template={template} key={scope} query={query} />}</ReadAdminRouteQuery>;
}

function TemplateEditorScreenContent({
  templateId, apiBaseUrl = 'http://localhost:3001', template: providedTemplate, query,
}: TemplateEditorScreenProps & { query: AdminRouteQuery }) {
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const router = useAdminRouter();
  const isPageVisible = useAdminPageIsVisible();
  const screenCache = useAdminScreenCache();
  const returnTo = workbenchReturnHref(query.get('returnTo'));
  const rawListReturn = query.get('listReturnTo');
  const listReturnTo = rawListReturn?.startsWith('/admin/scenarios?') ? rawListReturn : returnTo ?? '/admin/scenarios';
  const permCtx = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', permCtx);
  const canPublish = canUseRangePermission(session.profile, 'range.template.publish', permCtx);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permCtx);
  const canReadMineImages = canUseRangePermission(session.profile, 'range.image.private.read', permCtx);

  const [template, setTemplate] = useState<RangeTemplate | null>(() => readInitialTemplate(providedTemplate, templateId));
  const canEdit = canWrite && canReadImages && (!workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning))
    && (templateId === 'new' || (template?.canManage ?? Boolean(session.profile?.id && template?.ownerUserId === session.profile.id)));
  const [nodes, setNodes] = useState<TemplateNode[]>(() => readNodesFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId, workspace?.provider));
  const [edges, setEdges] = useState<TemplateEdge[]>(() => readEdgesFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId));
  const [regions, setRegions] = useState(() => readTopologyRegions(readResolvedTopologyGraph(readInitialTemplate(providedTemplate, templateId), templateId)?.regions));
  const [viewport, setViewport] = useState<TopologyViewport | null>(() => readViewportFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId));
  const [selection, setSelection] = useState<TopologySelection>({ nodeIds: [], edgeIds: [] });
  const panel = useNodePropertyPanel();
  const [feedback, setFeedback] = useState<{ message: string; tone: AdminNoticeTone } | null>(null);
  const setStatusMessage = (message: string, tone: AdminNoticeTone = 'info') => setFeedback(message ? { message, tone } : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const storedSession = readAdminSession();
  const requestScope = JSON.stringify([apiBaseUrl, session.profile?.id, session.profile?.role, storedSession?.sessionGeneration, workspace?.id, templateId]);
  const requestContextRef = useRef({ scope: requestScope });
  if (requestContextRef.current.scope !== requestScope) requestContextRef.current = { scope: requestScope };
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => { setIsSubmitting(false); }, [requestScope]);

  const captureRequestGuard = () => {
    const ctx = requestContextRef.current;
    return () => {
      if (!mountedRef.current || requestContextRef.current !== ctx) return false;
      if (workspace?.id && readCloudWorkspaceSelection(session.profile?.id) !== workspace.id) return false;
      const cur = readAdminSession();
      return !storedSession || (cur?.profile.id === storedSession.profile.id && cur.profile.role === storedSession.profile.role && cur.sessionGeneration === storedSession.sessionGeneration);
    };
  };

  const provider = templateProvider(template ?? providedTemplate, workspace?.provider);
  const activeContextId = workspace?.activeCloudAccountContextId ?? workspace?.contexts?.[0]?.id ?? null;
  const activeRegionId = workspace?.contexts?.find((item) => item.id === activeContextId)?.regionId;
  const sessionTokenRef = useRef(session.token);
  sessionTokenRef.current = session.token;
  const sessionKey = session.token ? `${session.profile?.id ?? ''}:${session.sessionGeneration ?? 0}` : '';

  const selectedNode = useMemo(
    () => (!selection.regionKey && selection.nodeIds.length === 1 && selection.edgeIds.length === 0 ? nodes.find((n) => n.id === selection.nodeIds[0]) ?? null : null),
    [nodes, selection],
  );
  const selectedEcsNode = useMemo(() => (selectedNode?.kind === 'ecs' ? selectedNode : null), [selectedNode]);

  const { platformImageAssets, openStackFlavors, openStackContainerImages, instanceTypeAvailability } = useTopologyCloudResources({
    apiBaseUrl, token: session.token, sessionReady: session.isReady, sessionKey, workspaceId: workspace?.id,
    provider, regionId: activeRegionId, canReadImages, canReadMineImages, canQueryAvailability: canEdit, selectedEcsNode,
    onImagesError: (msg) => setStatusMessage(msg, 'error'),
  });

  const topologyCacheKey = useMemo(() => readTopologyCacheKey(template, templateId), [template, templateId]);
  const graphSignature = useMemo(() => readTopologyGraphSignature(nodes, edges, regions), [edges, nodes, regions]);
  const savedGraphSignature = useMemo(() => {
    const saved = readTemplateTopologyGraph(template);
    return readTopologyGraphSignature(readNodesFromTopologyGraph(saved, template, workspace?.provider), readEdgesFromTopologyGraph(saved), saved?.regions);
  }, [template, workspace?.provider]);

  const discardingRef = useRef(false);
  useEffect(() => { if (isPageVisible) discardingRef.current = false; }, [isPageVisible]);

  const lastPersistedGraphRef = useRef('');
  if (!lastPersistedGraphRef.current) lastPersistedGraphRef.current = readPersistedTopologyGraphSignature(template);
  const historyRef = useRef<TopologyHistory | null>(null);
  if (!historyRef.current) historyRef.current = createTopologyHistory({ nodes, edges, viewport, ...topologyRegionFields(regions) });
  const [history, setHistoryState] = useState<TopologyHistory>(historyRef.current);

  function applyTemplateState(nextTemplate: RangeTemplate | null, options?: { ignoreCache?: boolean }) {
    if (!canWrite && nextTemplate) nextTemplate = { ...nextTemplate, canManage: false };
    const resolved = options?.ignoreCache ? readTemplateTopologyGraph(nextTemplate) : readResolvedTopologyGraph(nextTemplate, templateId);
    const nextNodes = readNodesFromTopologyGraph(resolved, nextTemplate, workspace?.provider);
    const nextEdges = readEdgesFromTopologyGraph(resolved);
    const nextViewport = resolved && typeof resolved === 'object' ? readTopologyViewport((resolved as { viewport?: unknown }).viewport) : null;
    const nextRegions = readTopologyRegions(resolved?.regions);
    setTemplate(nextTemplate); setNodes(nextNodes); setEdges(nextEdges); setRegions(nextRegions); setViewport(nextViewport);
    setSelection({ nodeIds: [], edgeIds: [] }); setFeedback(null); panel.setOpen(false);
    lastPersistedGraphRef.current = readPersistedTopologyGraphSignature(nextTemplate);
    historyRef.current = createTopologyHistory({ nodes: nextNodes, edges: nextEdges, viewport: nextViewport, ...topologyRegionFields(nextRegions) });
    setHistoryState(historyRef.current);
  }

  const leave = useUnsavedChanges({
    when: () => Boolean(isPageVisible && session.token && canEdit && graphSignature !== savedGraphSignature),
    onClose: () => router.push(listReturnTo),
    onDiscard: () => {
      discardingRef.current = true;
      removeTopologyGraphCache(topologyCacheKey);
      if (template) applyTemplateState(template, { ignoreCache: true });
    },
    pending: isSubmitting,
  });

  useEffect(() => { if (providedTemplate) applyTemplateState(providedTemplate); }, [providedTemplate, templateId]);

  useEffect(() => {
    const token = sessionTokenRef.current;
    if (providedTemplate || !templateId || templateId === 'new' || !session.isReady || !token) return;
    let isActive = true;
    applyTemplateState(null);
    setLoadError(null);
    queueMicrotask(async () => {
      if (!isActive) return;
      try {
        const nextTemplate = await fetchRangeTemplateById(apiBaseUrl, token, templateId);
        if (isActive) applyTemplateState(nextTemplate);
      } catch (error) {
        if (!isActive) return;
        applyTemplateState(null);
        setLoadError(error instanceof Error ? error.message : '编排模板加载失败');
      }
    });
    return () => { isActive = false; };
  }, [apiBaseUrl, providedTemplate, session.isReady, sessionKey, templateId, loadAttempt]);

  useEffect(() => {
    if (!canEdit || !topologyCacheKey || !template || discardingRef.current) return;
    writeTopologyGraphToCache(
      topologyCacheKey,
      writeTopologyViewport({ schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION, nodes, edges, ...topologyRegionFields(regions) } satisfies ScenarioGraphDraft, viewport),
      lastPersistedGraphRef.current,
    );
  }, [canEdit, edges, nodes, regions, template, topologyCacheKey, viewport]);

  const linkedSwitchIdsByHostId = useLinkedSwitchIdsByHostId(nodes, edges);

  const commitSnapshot = (next: TopologySnapshot, message: string) => {
    const nextHistory = pushTopologySnapshot(historyRef.current!, next);
    if (nextHistory === historyRef.current) return;
    historyRef.current = nextHistory; setHistoryState(nextHistory);
    setNodes(nextHistory.present.nodes); setEdges(nextHistory.present.edges);
    setRegions(nextHistory.present.regions ?? []); setViewport(nextHistory.present.viewport);
    setStatusMessage(message);
  };

  const restoreHistory = (nextHistory: TopologyHistory, message: string) => {
    if (nextHistory === historyRef.current) return;
    historyRef.current = nextHistory; setHistoryState(nextHistory);
    setNodes(nextHistory.present.nodes); setEdges(nextHistory.present.edges);
    setRegions(nextHistory.present.regions ?? []); setViewport(nextHistory.present.viewport);
    setSelection(clearTopologyObjects); panel.setOpen(false); setStatusMessage(message);
  };

  const handleSelectionChange = (nextSelection: TopologySelection) => {
    const nodeIds = [...new Set(nextSelection.nodeIds.filter((id) => nodes.some((n) => n.id === id)))];
    const edgeIds = [...new Set(nextSelection.edgeIds.filter((id) => edges.some((e) => e.id === id)))];
    const next = nextSelection.regionKey ? clearTopologyObjects(nextSelection) : { nodeIds, edgeIds };
    const changed = !hasSameTopologySelection(selection, next);
    setSelection((cur) => (hasSameTopologySelection(cur, next) ? cur : next));
    if (!nextSelection.regionKey && nodeIds.length === 1 && edgeIds.length === 0 && changed) panel.openOnSelection();
    if (nodeIds.length === 0 && edgeIds.length > 0) setStatusMessage('已选择连线，可执行删除。');
  };

  const handleFlowNodeActivate = (nodeId: string) => {
    if (!nodes.some((n) => n.id === nodeId)) return;
    const next = { nodeIds: [nodeId], edgeIds: [] };
    setSelection((cur) => (hasSameTopologySelection(cur, next) ? cur : next));
    panel.openOnSelection();
  };

  function handleAddNode(kind: string, position?: { x: number; y: number }) {
    if (!canEdit || isSubmitting || !['router', 'switch', 'ecs', 'container'].includes(kind)) return;
    if (kind === 'router' && nodes.some((n) => n.kind === 'router')) { setStatusMessage('当前拓扑只允许一个 Router。', 'warning'); return; }
    const nextNodeId = nextAvailableGraphId(kind, nodes.map((n) => n.id));
    let kindCount = nodes.filter((n) => n.kind === kind).length + 1;
    while (kind !== 'router' && nodes.some((n) => n.kind === kind && n.label === readDefaultNodeLabel(kind as TemplateNode['kind'], kindCount))) kindCount += 1;
    const switches = nodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch');
    let switchCidr = '';
    if (kind === 'switch') {
      try { switchCidr = nextAvailableSwitchCidr(nodes); }
      catch (err) { setStatusMessage(err instanceof Error ? err.message : '没有可用的交换机网段', 'error'); return; }
    }
    const hostCount = nodes.filter((n) => n.kind === 'ecs' || n.kind === 'container').length + 1;
    const nextNode: TemplateNode =
      kind === 'switch' ? createDefaultSwitchNode(nextNodeId, readDefaultNodeLabel('switch', kindCount), nextAvailableGraphId('zone', switches.map((n) => n.zoneKey)), switchCidr, kindCount)
        : kind === 'router' ? { id: nextNodeId, kind: 'router', label: readDefaultNodeLabel('router', kindCount), position: createNodePosition('router', kindCount), description: '', routeRole: 'egress', egressType: 'internet', bindEip: false }
        : kind === 'container' ? {
            id: nextNodeId, kind: 'container', label: readDefaultNodeLabel('container', kindCount), position: createNodePosition('container', hostCount),
            image: openStackContainerImages[0]?.imageReference ?? '', zoneKey: switches[0]?.zoneKey ?? 'core', switchId: switches[0]?.id, fixedIp: '',
            ports: [{ containerPort: 80, protocol: 'tcp' }], env: {}, cpuLimit: 1, memoryLimitMb: 512, diskQuotaGb: 10, privileged: false, capabilitiesAdd: [], publicAccess: { mode: 'none' }, description: '',
          }
        : { ...createDefaultEcsNode(nextNodeId, readDefaultNodeLabel('ecs', kindCount), 'core', '', false, kindCount, provider), position: createNodePosition('ecs', hostCount) };
    const pos = position && Number.isFinite(position.x) && Number.isFinite(position.y) ? position : nextNode.position;
    const positioned = pos ? { ...nextNode, position: pos } : nextNode;
    const initSw = positioned.kind === 'container' && positioned.switchId ? switches.find((s) => s.id === positioned.switchId) : undefined;
    const nextEdges: TemplateEdge[] = initSw
      ? [...edges, { id: `edge-${initSw.id}-${positioned.id}`, fromNodeId: initSw.id, toNodeId: positioned.id, relationType: 'manual', label: `${initSw.label} -> ${positioned.label}` }]
      : edges;
    commitSnapshot({ nodes: [...nodes, positioned], edges: nextEdges, viewport }, `已添加${positioned.label}，可继续补充属性和关系。`);
    setSelection({ nodeIds: [positioned.id], edgeIds: [] });
    panel.openOnSelection();
  }

  function handleUpdateNode(nodeId: string, nextNode: TemplateNode) {
    if (!canEdit || isSubmitting) return;
    const nextNodes = nodes.map((node) => {
      if (node.id !== nodeId || node.kind !== 'ecs' || nextNode.kind !== 'ecs') return node.id === nodeId ? nextNode : node;
      const primaryPrivateIp = nextNode.nics?.[0]?.privateIp?.trim() || nextNode.privateIp.trim();
      const primarySwitch = nodes.find((c) => c.id === nextNode.nics?.[0]?.switchId && c.kind === 'switch');
      const explicitFixed = nextNode.instanceTypeStrategy?.mode === 'fixed' && Boolean(nextNode.instanceType?.trim()) && nextNode.instanceType !== node.instanceType;
      return {
        ...nextNode,
        zoneKey: primarySwitch?.kind === 'switch' ? primarySwitch.zoneKey : nextNode.zoneKey,
        privateIp: primaryPrivateIp,
        ...applyEconomyInstanceType(nextNode, { preserveExisting: explicitFixed || (node.cpu === nextNode.cpu && node.memory === nextNode.memory), provider }),
      };
    });
    commitSnapshot({ ...reconcileHostNicConnections(nodes, nextNodes, edges, nodeId), viewport }, '已更新节点属性。');
  }

  function handleFlowConnect(connection: { source: string; target: string }) {
    if (!canEdit || isSubmitting) return;
    const src = nodes.find((n) => n.id === connection.source), tgt = nodes.find((n) => n.id === connection.target);
    if (!src || !tgt) { setStatusMessage('连线节点不存在，请重新选择。', 'warning'); return; }
    const norm = normalizeManualEdgePair(src, tgt);
    const from = norm?.fromNode ?? src, to = norm?.toNode ?? tgt;
    if (edges.some((e) => e.fromNodeId === from.id && e.toNodeId === to.id)) { setStatusMessage(`已存在 ${src.label} -> ${tgt.label} 的连线。`); return; }
    const validation = validateManualEdge({ sourceNode: src, targetNode: tgt, edges });
    if (!validation.ok) { setStatusMessage(validation.reason, 'warning'); return; }
    const nextEdge: TemplateEdge = { id: `edge-${from.id}-${to.id}`, fromNodeId: from.id, toNodeId: to.id, relationType: 'manual', label: `${from.label} -> ${to.label}` };
    const nextNodes = from.kind === 'switch' && to.kind === 'ecs'
      ? nodes.map((n) => (n.id === to.id && n.kind === 'ecs' ? syncHostNicsWithLinkedSwitch(n, from) : n))
      : from.kind === 'switch' && to.kind === 'container'
        ? nodes.map((n) => (n.id === to.id && n.kind === 'container' ? { ...n, switchId: from.id, zoneKey: from.zoneKey } : n))
        : nodes;
    commitSnapshot({ nodes: nextNodes, edges: [...edges, nextEdge], viewport }, `已创建连线：${from.label} -> ${to.label}`);
    setSelection({ nodeIds: [to.id], edgeIds: [] });
    panel.openOnSelection();
  }

  function handleDeleteSelection() {
    if (!canEdit || isSubmitting) return;
    const selNodes = new Set(selection.nodeIds), selEdges = new Set(selection.edgeIds);
    const deletedNodes = nodes.filter((n) => selNodes.has(n.id));
    const deletedEdges = edges.filter((e) => selEdges.has(e.id) || selNodes.has(e.fromNodeId) || selNodes.has(e.toNodeId));
    if (!deletedNodes.length && !deletedEdges.length) { setStatusMessage('请先选择一个节点或连线，再执行删除。', 'warning'); return; }
    let nextNodes = nodes.filter((n) => !selNodes.has(n.id));
    for (const dn of deletedNodes) nextNodes = cleanupNodeReferencesAfterDeletion(nextNodes, dn);
    for (const de of deletedEdges) nextNodes = cleanupEdgeReferencesAfterDeletion(nextNodes, de);
    const msg = deletedNodes.length === 1 && !selection.edgeIds.length ? `已删除节点：${deletedNodes[0]!.label}`
      : !deletedNodes.length && deletedEdges.length === 1 ? '已删除连线'
      : `已删除 ${deletedNodes.length} 个节点和 ${deletedEdges.length} 条连线`;
    commitSnapshot({ nodes: nextNodes, edges: edges.filter((e) => !deletedEdges.includes(e)), viewport }, msg);
    setSelection({ nodeIds: [], edgeIds: [] });
    panel.setOpen(false);
  }

  function handlePositionsCommit(positions: Array<{ id: string; position: { x: number; y: number } }>, nextRegions?: TopologyRegion[]) {
    if (!canEdit || isSubmitting) return;
    const byId = new Map(positions.filter(({ position }) => Number.isFinite(position.x) && Number.isFinite(position.y)).map(({ id, position }) => [id, position]));
    const nextNodes = nodes.map((n) => {
      const p = byId.get(n.id);
      return p && (n.position?.x !== p.x || n.position?.y !== p.y) ? { ...n, position: p } : n;
    });
    if (nextNodes.every((n, i) => n === nodes[i]) && !nextRegions) return;
    commitSnapshot({ nodes: nextNodes, edges, viewport, ...(nextRegions ? { regions: nextRegions } : {}) }, '已移动选中节点。');
  }

  function handleViewportCommit(nextViewport: TopologyViewport) {
    const validated = readTopologyViewport(nextViewport);
    if (!validated) return;
    historyRef.current = { ...historyRef.current!, present: { ...historyRef.current!.present, viewport: validated } };
    setViewport(validated);
  }

  function handleLayoutAll(canvas?: TopologyLayoutSize) {
    if (!canEdit || isSubmitting || !nodes.length) return;
    try { commitSnapshot({ nodes: layoutTopology(nodes, edges, canvas), edges, viewport }, ''); }
    catch { setStatusMessage('自动布局失败，请保留当前节点位置。', 'error'); }
  }

  async function handleDetectTopology() {
    if (!canEdit || !template || !session.token || isSubmitting) return;
    const invalidPw = readInvalidCustomPasswordMessage(nodes, platformImageAssets);
    if (invalidPw) { setStatusMessage(invalidPw, 'error'); return; }
    const isCurrentRequest = captureRequestGuard();
    const newSessionKey = workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY);
    setIsSubmitting(true);
    let payload: ReturnType<typeof buildValidatedTemplatePayload>;
    try {
      let first: { region: string; label: string } | undefined;
      const imageById = new Map(platformImageAssets.map((a) => [a.id, a]));
      for (const node of nodes) {
        if (node.kind !== 'ecs' || !node.platformImageAssetId) continue;
        const region = imageById.get(node.platformImageAssetId)?.regionId;
        if (!region) continue;
        if (first && first.region !== region) throw new Error(`${first.label} 的镜像位于 ${first.region}，${node.label} 的镜像位于 ${region}。请为同一编排选择同一区域的镜像。`);
        first ??= { region, label: node.label };
      }
      if (!isCurrentRequest()) return;
      payload = buildValidatedTemplatePayload({ template, nodes, edges, regions, viewport, provider, platformImageAssets });
    } catch (error) {
      if (isCurrentRequest()) { setStatusMessage(readPersistTopologyErrorMessage(error), 'error'); setIsSubmitting(false); }
      return;
    }
    try {
      const prevCacheKey = topologyCacheKey;
      const nextTemplate = template.id === 'new'
        ? await createRangeTemplate(apiBaseUrl, session.token, { name: template.name?.trim() || '未命名拓扑', description: template.description?.trim() || undefined, ...payload })
        : await validateAndSaveRangeTemplate(apiBaseUrl, session.token, template.id, { ...payload, expectedRevision: template.revision });
      if (!isCurrentRequest()) return;
      const nextCacheKey = readTopologyCacheKey(nextTemplate, nextTemplate.id);
      if (prevCacheKey && prevCacheKey !== nextCacheKey) removeTopologyGraphCache(prevCacheKey);
      if (template.id === 'new' && typeof window !== 'undefined') window.sessionStorage.removeItem(newSessionKey);
      applyTemplateState(nextTemplate);
      screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setStatusMessage('拓扑检测通过，已保存', 'success');
      if (template.id === 'new') router.replace(`/admin/scenarios/${nextTemplate.id}`);
    } catch (error) {
      if (isCurrentRequest()) setStatusMessage(readPersistTopologyErrorMessage(error), 'error');
    } finally {
      if (isCurrentRequest()) setIsSubmitting(false);
    }
  }

  async function handlePublishTemplate() {
    if (!canPublish || !canEdit || !template || !session.token || isSubmitting) return;
    const invalidPw = readInvalidCustomPasswordMessage(nodes, platformImageAssets);
    if (invalidPw) { setStatusMessage(invalidPw, 'error'); return; }
    if (template.id === 'new' || graphSignature !== savedGraphSignature) { setStatusMessage('请先点击“检测与保存”，再发布到平台。', 'warning'); return; }
    if (template.status === 'published') { setStatusMessage('当前拓扑已发布到平台。'); return; }
    const isCurrentRequest = captureRequestGuard();
    setIsSubmitting(true);
    try {
      const prevCacheKey = topologyCacheKey;
      const nextTemplate = await shareRangeTemplate(apiBaseUrl, session.token, template.id, { expectedRevision: template.revision });
      if (!isCurrentRequest()) return;
      const nextCacheKey = readTopologyCacheKey(nextTemplate, nextTemplate.id);
      if (prevCacheKey && prevCacheKey !== nextCacheKey) removeTopologyGraphCache(prevCacheKey);
      applyTemplateState(nextTemplate);
      screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setStatusMessage('拓扑已发布到平台。', 'success');
    } catch (error) {
      if (isCurrentRequest()) setStatusMessage(readPublishErrorMessage(error), 'error');
    } finally {
      if (isCurrentRequest()) setIsSubmitting(false);
    }
  }

  if (!isPageVisible) return null;
  if (!template && session.isReady && !session.token) {
    return (
      <section className="admin-panel admin-login-panel">
        <h2>请先登录管理员后台</h2>
        <p className="admin-empty">当前没有有效会话，无法打开编排中心页。</p>
        <AdminRouteLink href="/admin/login">返回登录页</AdminRouteLink>
      </section>
    );
  }
  if (!template) {
    if (loadError) {
      return (
        <section className="admin-panel">
          {returnTo ? <WorkbenchResourceContext onReturn={leave.close} /> : null}
          <AdminNotice tone="error" className="mb-3">编排模板加载失败：{loadError}</AdminNotice>
          <Button type="button" onClick={() => setLoadAttempt((a) => a + 1)}>重试加载</Button>
          <AdminRouteLink href={listReturnTo}>返回编排中心</AdminRouteLink>
        </section>
      );
    }
    return <>{returnTo && <WorkbenchResourceContext onReturn={leave.close} />}<AdminRoutePlaceholder label="正在读取编排模板" /></>;
  }

  return (
    <section className="template-editor-screen">
      <header data-slot="admin-page-header">
        <div className="template-editor-toolbar-copy admin-page-header-copy">
          <div className="template-editor-toolbar-identity">
            <h1 title={template.name ?? template.slug}>{template.name ?? template.slug}</h1>
            <Badge className="template-editor-toolbar-status" variant={template.status === 'published' ? 'default' : 'outline'}>
              {template.status === 'published' ? '已发布' : '私有'}
            </Badge>
            {!canEdit && <Badge variant="outline">只读</Badge>}
            {feedback ? <AdminNotice className="template-editor-feedback" tone={feedback.tone} role="status" title={feedback.message}>{feedback.message}</AdminNotice> : null}
          </div>
        </div>
        <div className="template-editor-toolbar-actions" data-slot="admin-page-header-actions">
          {rawListReturn || !returnTo ? <Button size="sm" variant="outline" onClick={leave.close}>返回编排中心</Button> : <WorkbenchResourceContext onReturn={leave.close} />}
          {canEdit ? (
            <>
              <Button className="border border-destructive/40 bg-card hover:bg-destructive/10 hover:text-destructive"
                disabled={(selection.nodeIds.length === 0 && selection.edgeIds.length === 0) || isSubmitting}
                onClick={handleDeleteSelection} size="sm" type="button" variant="destructive">删除选中</Button>
              <Button disabled={isSubmitting} onClick={() => void handleDetectTopology()} size="sm" type="button" variant="outline">检测与保存</Button>
              <Button disabled={!canPublish || isSubmitting} onClick={() => void handlePublishTemplate()} size="sm" type="button">发布到平台</Button>
            </>
          ) : null}
        </div>
      </header>

      {leave.confirmation}
      <div className="template-editor-grid">
        <TopologyFlowCanvas
          mode={canEdit ? 'edit' : 'readonly'} editingDisabled={isSubmitting} showContainer={provider === 'openstack'}
          canUndo={history.past.length > 0} canRedo={history.future.length > 0}
          nodes={nodes} edges={edges} regions={regions}
          onRegionsChange={(next) => { if (canEdit && !isSubmitting) commitSnapshot({ nodes, edges, viewport, regions: readTopologyRegions(next) }, '已更新画布区域。'); }}
          viewport={viewport} onAddNode={handleAddNode} onConnect={handleFlowConnect}
          onDeleteSelection={handleDeleteSelection} onLayoutAll={handleLayoutAll} onNodeActivate={handleFlowNodeActivate}
          onPositionsCommit={handlePositionsCommit}
          onRedo={() => { if (canEdit && !isSubmitting) restoreHistory(redoTopology(historyRef.current!), '已重做上一步拓扑操作。'); }}
          onSelectionChange={handleSelectionChange}
          onUndo={() => { if (canEdit && !isSubmitting) restoreHistory(undoTopology(historyRef.current!), '已撤销上一步拓扑操作。'); }}
          onViewportCommit={handleViewportCommit} selection={selection}
        />
        {selectedNode && panel.mobile && !panel.open ? <NodePropertyTrigger label={selectedNode.label} onOpen={() => panel.setOpen(true)} /> : null}
        {selectedNode && panel.open ? (
          <TemplatePropertyPanel
            readOnly={!canEdit || isSubmitting} selectedNode={selectedNode} allNodes={nodes}
            platformImageAssets={platformImageAssets} instanceTypeAvailability={selectedEcsNode ? instanceTypeAvailability : null}
            linkedSwitchIdsByHostId={linkedSwitchIdsByHostId} cloudProvider={provider}
            openStackFlavors={openStackFlavors} openStackContainerImages={openStackContainerImages}
            onUpdateNode={handleUpdateNode} onClose={() => panel.setOpen(false)}
          />
        ) : null}
      </div>
    </section>
  );
}
