'use client';

import './topology-flow-vendor.css';
import React from 'react';
import { createClientUuid } from '@/lib/client-uuid';
import { MAX_TOPOLOGY_REGIONS, type TopologyRegion, type TopologyRegionBounds } from '@aliyun-cyber-range/scenario-runtime';
import {
  Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, SelectionMode,
  useNodesState, useReactFlow, useStoreApi,
  type Connection, type NodeChange, type NodeTypes, type OnSelectionChangeParams, type XYPosition,
} from '@xyflow/react';
import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TemplateEdge } from './template-editor-screen';
import {
  applyNodeSelection, buildUpdatedRegions, computeInitialFitViewport, computeResizeAdjustedViewport,
  findResourceInsertionPosition, hasSameViewport, isEditableKeyboardTarget, isTopologyResourceKind,
  syncFlowNodesFromExternal, TOPOLOGY_FIT_VIEW_OPTIONS,
} from './topology-canvas-helpers';
import { fromFlowNodes, toFlowEdges, toFlowNodes } from './topology-flow-adapter';
import type { TopologyLayoutSize } from './topology-flow-layout';
import { TopologyFlowNode } from './topology-flow-node';
import { TopologyFlowResourceRail, type TopologyResourceKind } from './topology-flow-resource-rail';
import { TopologyFlowToolbar } from './topology-flow-toolbar';
import {
  hasSameTopologySelection,
  type TopologyFlowNode as TopologyFlowNodeState,
  type TopologySelection,
  type TopologyViewport,
} from './topology-flow-types';
import { TopologyNetworkEdge } from './topology-network-edge';
import { buildCanvasRegions, regionKey, TopologyNetworkRegions, type CanvasRegion } from './topology-network-regions';
import { TopologyRegionDrawing } from './topology-region-drawing';
import { TopologyRegionProperties, type RegionPatch } from './topology-region-properties';

const topologyNodeTypes = {
  'topology-router': TopologyFlowNode,
  'topology-switch': TopologyFlowNode,
  'topology-ecs': TopologyFlowNode,
  'topology-container': TopologyFlowNode,
} satisfies NodeTypes;
const topologyEdgeTypes = { 'topology-network': TopologyNetworkEdge };
const emptyRegions: TopologyRegion[] = [];

type NodePositionCommit = { id: string; position: XYPosition };
export type TopologyFlowCanvasMode = 'edit' | 'layout' | 'readonly';

export type TopologyFlowCanvasProps = {
  nodes: TemplateNode[];
  edges: TemplateEdge[];
  regions?: TopologyRegion[];
  onRegionsChange?: (regions: TopologyRegion[]) => void;
  fullscreenTargetSelector?: string;
  mode?: TopologyFlowCanvasMode;
  editingDisabled?: boolean;
  showContainer?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  viewport: TopologyViewport | null;
  onAddNode: (kind: TopologyResourceKind, position?: XYPosition) => void;
  onConnect: (connection: { source: string; target: string }) => void;
  onDeleteSelection: () => void;
  onLayoutAll: (canvas?: TopologyLayoutSize) => void;
  onNodeActivate: (nodeId: string) => void;
  onPositionsCommit: (positions: NodePositionCommit[], regions?: TopologyRegion[]) => void;
  onRedo: () => void;
  onSelectionChange: (selection: TopologySelection) => void;
  onUndo: () => void;
  onViewportCommit: (viewport: TopologyViewport) => void;
  selection: TopologySelection;
};

function TopologyFlowCanvasInner({
  edges, regions = emptyRegions, onRegionsChange, fullscreenTargetSelector = '.template-editor-grid',
  mode = 'edit', editingDisabled = false, showContainer = false, canUndo = true, canRedo = true,
  nodes, onAddNode, onConnect, onDeleteSelection, onLayoutAll, onNodeActivate, onPositionsCommit,
  onRedo, onSelectionChange, onUndo, onViewportCommit, selection, viewport,
}: TopologyFlowCanvasProps) {
  const isReadonly = mode === 'readonly';
  const canChangeConnections = mode === 'edit' && !editingDisabled;
  const [connectMode, setConnectMode] = React.useState(false);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const fullscreenLabel = isReadonly ? (isFullscreen ? '退出全屏查看' : '全屏查看') : (isFullscreen ? '退出全屏编辑模式' : '进入全屏编辑模式');
  const [isMiniMapVisible, setIsMiniMapVisible] = React.useState(false);
  const [drawingRegion, setDrawingRegion] = React.useState(false);
  const [editingRegionKey, setEditingRegionKey] = React.useState<string | null>(null);
  const [gestureHintOpen, setGestureHintOpen] = React.useState(false);
  const gestureHintId = React.useId();
  const selectedRegionKey = selection.regionKey ?? null;
  const canvasRef = React.useRef<HTMLDivElement>(null);
  const workbenchRef = React.useRef<HTMLElement>(null);
  const toolbarRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const workbench = workbenchRef.current, toolbar = toolbarRef.current;
    if (!workbench || !toolbar) return;
    const updateClearance = () => {
      const rail = workbench.querySelector<HTMLElement>('.topology-resource-rail');
      workbench.style.setProperty('--topology-palette-top', `${Math.max(40, toolbar.offsetTop + toolbar.offsetHeight + 8 - (rail?.offsetTop ?? 0))}px`);
      workbench.style.setProperty('--topology-toolbar-clearance', `${toolbar.offsetTop + toolbar.offsetHeight + 8}px`);
    };
    updateClearance();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateClearance);
    observer.observe(toolbar); observer.observe(workbench);
    return () => observer.disconnect();
  }, [gestureHintOpen]);

  React.useEffect(() => {
    if (!gestureHintOpen) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setGestureHintOpen(false); } };
    document.addEventListener('keydown', close, true);
    return () => document.removeEventListener('keydown', close, true);
  }, [gestureHintOpen]);

  const { fitView, getNodesBounds, screenToFlowPosition, setViewport } = useReactFlow();
  const flowStore = useStoreApi();
  const canEditRegions = !isReadonly && !editingDisabled && Boolean(onRegionsChange);
  const isDrawingRegion = canEditRegions && drawingRegion;
  const isConnectMode = canChangeConnections && !isDrawingRegion && connectMode;
  const canMoveRegions = !isReadonly && !editingDisabled && !isConnectMode && !isDrawingRegion;
  const topologyFlowNodes = React.useMemo(() => toFlowNodes(nodes, edges, isConnectMode), [edges, isConnectMode, nodes]);
  const externalFlowNodes = React.useMemo(() => applyNodeSelection(topologyFlowNodes, selection), [selection, topologyFlowNodes]);
  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState<TopologyFlowNodeState>(externalFlowNodes);
  const regionMoveRef = React.useRef<{ nodes: TopologyFlowNodeState[]; regions: CanvasRegion[] } | null>(null);
  const [movingRegion, setMovingRegion] = React.useState<CanvasRegion | null>(null);
  const nodeDragRef = React.useRef(false);
  const cancelledNodeDragRef = React.useRef(false);
  const keyboardMoveRef = React.useRef(false);
  const marqueePointerRef = React.useRef<{ target: HTMLElement; pointerId: number; selection: TopologySelection } | null>(null);
  const externalFlowNodesRef = React.useRef(externalFlowNodes);
  externalFlowNodesRef.current = externalFlowNodes;
  const canvasRegions = React.useMemo(() => buildCanvasRegions(fromFlowNodes(flowNodes), edges, regions), [flowNodes, edges, regions]);
  const visibleRegions = React.useMemo(() => {
    if (!movingRegion || !regionMoveRef.current) return canvasRegions;
    const currentByKey = new Map(canvasRegions.map((r) => [regionKey(r), r]));
    return regionMoveRef.current.regions.flatMap((r) => {
      const cur = currentByKey.get(regionKey(r));
      return cur ? [cur] : regionKey(r) === regionKey(movingRegion) ? [movingRegion] : [];
    });
  }, [canvasRegions, movingRegion]);
  const selectedRegion = visibleRegions.find((r) => regionKey(r) === selectedRegionKey);
  const routedFlowEdges = React.useMemo(() => toFlowEdges(nodes, edges), [nodes, edges]);
  const flowEdges = React.useMemo(() => {
    const selectedEdgeIds = new Set(selection.edgeIds);
    return routedFlowEdges.map((edge) => ({ ...edge, selected: selectedEdgeIds.has(edge.id) }));
  }, [routedFlowEdges, selection.edgeIds]);

  const syncedTopologyNodesRef = React.useRef(nodes);
  const syncedConnectModeRef = React.useRef(isConnectMode);
  const syncedEdgesRef = React.useRef(edges);
  const selectionRef = React.useRef(selection);
  const pendingExternalSelectionRef = React.useRef<TopologySelection | null>(null);
  const previousSelectionRef = React.useRef(selection);
  const onSelectionChangeRef = React.useRef(onSelectionChange);
  const knownViewportRef = React.useRef<TopologyViewport | null>(viewport);
  const pendingExternalViewportRef = React.useRef<TopologyViewport | null>(null);
  const pendingFitViewAfterLayoutRef = React.useRef(false);
  const [layoutFitRequestId, setLayoutFitRequestId] = React.useState(0);

  if (!hasSameTopologySelection(previousSelectionRef.current, selection)) {
    previousSelectionRef.current = selection;
    pendingExternalSelectionRef.current = selection;
  }
  selectionRef.current = selection;
  onSelectionChangeRef.current = onSelectionChange;

  React.useEffect(() => {
    const pending = pendingExternalSelectionRef.current;
    if (!pending) return;
    const id = window.setTimeout(() => { if (pendingExternalSelectionRef.current === pending) pendingExternalSelectionRef.current = null; }, 0);
    return () => window.clearTimeout(id);
  }, [selection]);

  React.useEffect(() => {
    const flags = { topology: syncedTopologyNodesRef.current !== nodes, connectMode: syncedConnectModeRef.current !== isConnectMode, edges: syncedEdgesRef.current !== edges };
    syncedTopologyNodesRef.current = nodes; syncedConnectModeRef.current = isConnectMode; syncedEdgesRef.current = edges;
    setFlowNodes((cur) => syncFlowNodesFromExternal(cur, externalFlowNodes, flags));
  }, [edges, externalFlowNodes, isConnectMode, nodes, setFlowNodes]);

  const readFullscreenTarget = () => workbenchRef.current?.closest<HTMLElement>(fullscreenTargetSelector) ?? workbenchRef.current;
  React.useEffect(() => {
    const sync = () => setIsFullscreen(document.fullscreenElement === readFullscreenTarget());
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const initialNodesFittedRef = React.useRef(false);
  React.useEffect(() => {
    if (initialNodesFittedRef.current || flowNodes.length === 0) return;
    initialNodesFittedRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      const canvas = canvasRef.current;
      if (!canvas || canvas.clientWidth <= 0 || canvas.clientHeight <= 0) {
        if (!viewport) void fitView({ duration: 0, ...TOPOLOGY_FIT_VIEW_OPTIONS });
        return;
      }
      const fitted = computeInitialFitViewport(getNodesBounds(flowNodes), canvasRegions, canvas.clientWidth, canvas.clientHeight, viewport);
      if (fitted) { pendingExternalViewportRef.current = fitted; knownViewportRef.current = fitted; void setViewport(fitted); }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [canvasRegions, fitView, flowNodes, getNodesBounds, setViewport, viewport]);

  React.useEffect(() => {
    if (hasSameViewport(knownViewportRef.current, viewport)) return;
    knownViewportRef.current = viewport;
    if (viewport) { pendingExternalViewportRef.current = viewport; void setViewport(viewport); return; }
    pendingExternalViewportRef.current = null;
    void fitView({ duration: 180, ...TOPOLOGY_FIT_VIEW_OPTIONS });
  }, [fitView, setViewport, viewport]);

  const selectedNodeId = selection.nodeIds.length === 1 ? selection.nodeIds[0] : null;
  const previousCanvasSize = React.useRef<TopologyLayoutSize | null>(null);
  React.useEffect(() => {
    const canvas = canvasRef.current, toolbar = toolbarRef.current;
    if (!canvas || !toolbar || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!canvas.clientWidth || !canvas.clientHeight) return;
      const prev = previousCanvasSize.current;
      const curSize = { width: canvas.clientWidth, height: canvas.clientHeight };
      previousCanvasSize.current = curSize;
      if (!selectedNodeId || nodeDragRef.current || regionMoveRef.current) return;
      const node = externalFlowNodesRef.current.find((c) => c.id === selectedNodeId);
      if (!node) return;
      const next = computeResizeAdjustedViewport(canvas, toolbar, prev, curSize, node, getNodesBounds(externalFlowNodesRef.current), flowStore.getState().transform);
      if (next) { pendingExternalViewportRef.current = next; void setViewport(next); }
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [flowStore, getNodesBounds, selectedNodeId, setViewport]);

  const reportSelectionChange = React.useCallback((nextSelection: TopologySelection, force = false) => {
    if (!force && hasSameTopologySelection(selectionRef.current, nextSelection)) return;
    onSelectionChangeRef.current(nextSelection);
  }, []);

  const handleSelectionChange = React.useCallback(({ nodes: selNodes, edges: selEdges }: OnSelectionChangeParams) => {
    const next = { edgeIds: selEdges.map((e) => e.id), nodeIds: selNodes.map((n) => n.id) };
    const pending = pendingExternalSelectionRef.current;
    if (pending) {
      if (hasSameTopologySelection({ ...pending, regionKey: undefined }, next)) pendingExternalSelectionRef.current = null;
      return;
    }
    if (selectionRef.current.regionKey && !next.nodeIds.length && !next.edgeIds.length) return;
    reportSelectionChange(next);
  }, [reportSelectionChange]);

  React.useEffect(() => { if (editingRegionKey && editingRegionKey !== selectedRegionKey) setEditingRegionKey(null); }, [editingRegionKey, selectedRegionKey]);

  const selectRegion = (region: Pick<TopologyRegion, 'id' | 'kind'>) => {
    const nextKey = regionKey(region);
    if (editingRegionKey && editingRegionKey !== nextKey) setEditingRegionKey(null);
    reportSelectionChange({ edgeIds: [], nodeIds: [], regionKey: nextKey }, true);
  };
  const closeRegionSelection = () => {
    setEditingRegionKey(null);
    if (selectionRef.current.regionKey) reportSelectionChange({ edgeIds: [], nodeIds: [] }, true);
  };
  const updateRegion = (region: CanvasRegion, patch: RegionPatch) => {
    if (!canEditRegions) return;
    const next = buildUpdatedRegions(regions, region, patch);
    if (next) onRegionsChange?.(next);
  };
  const removeRegion = (region: CanvasRegion) => {
    if (!canEditRegions) return;
    setEditingRegionKey(null);
    const key = regionKey(region);
    if (!regions.some((item) => regionKey(item) === key)) return;
    onRegionsChange?.(regions.filter((item) => regionKey(item) !== key));
    if (region.kind === 'manual') closeRegionSelection();
  };
  const createRegion = (bounds: TopologyRegionBounds) => {
    if (!canEditRegions || regions.length >= MAX_TOPOLOGY_REGIONS) return;
    const region: TopologyRegion = { kind: 'manual', id: createClientUuid(), title: '画布说明', color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', ...bounds };
    onRegionsChange?.([...regions, region]);
    setDrawingRegion(false);
    selectRegion(region);
    setEditingRegionKey(regionKey(region));
  };

  const startRegionMove = (region: CanvasRegion) => {
    if (!canMoveRegions) return;
    const memberIds = new Set(region.nodeIds);
    regionMoveRef.current = { nodes: flowNodes.filter((n) => memberIds.has(n.id)), regions: canvasRegions };
    setMovingRegion(region);
  };
  const previewRegionMove = (delta: XYPosition) => {
    const gesture = regionMoveRef.current;
    if (!gesture) return;
    const origins = new Map(gesture.nodes.map((n) => [n.id, n.position]));
    setFlowNodes((cur) => cur.map((n) => (origins.has(n.id) ? { ...n, position: { x: origins.get(n.id)!.x + delta.x, y: origins.get(n.id)!.y + delta.y } } : n)));
  };
  const finishRegionMove = (region: CanvasRegion, bounds: TopologyRegionBounds | null) => {
    const gesture = regionMoveRef.current;
    regionMoveRef.current = null;
    setMovingRegion(null);
    if (!gesture) return;
    if (!bounds || !canMoveRegions) {
      const origins = new Map(gesture.nodes.map((n) => [n.id, n.position]));
      setFlowNodes((cur) => cur.map((n) => (origins.has(n.id) ? { ...n, position: origins.get(n.id)! } : n)));
      return;
    }
    const delta = { x: bounds.x - region.x, y: bounds.y - region.y };
    const positions = gesture.nodes.map((n) => ({ id: n.id, position: { x: n.position.x + delta.x, y: n.position.y + delta.y } }));
    if (region.kind === 'manual') {
      onPositionsCommit(positions, regions.map((item) => (regionKey(item) === regionKey(region) ? { ...item, ...bounds } : item)));
    } else if (positions.length) {
      const key = regionKey(region);
      const existing = regions.find((item) => regionKey(item) === key);
      if (existing && existing.kind === 'network' && typeof existing.x === 'number' && typeof existing.y === 'number') {
        onPositionsCommit(positions, regions.map((item) => (regionKey(item) === key ? { ...item, x: existing.x! + delta.x, y: existing.y! + delta.y } : item)));
      } else {
        onPositionsCommit(positions);
      }
    }
  };

  const cancelMarqueeSelection = React.useCallback((notifyPane = true) => {
    const pointer = marqueePointerRef.current;
    marqueePointerRef.current = null;
    if (!pointer || !flowStore.getState().userSelectionRect) return;
    if (notifyPane) pointer.target.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: pointer.pointerId }));
    flowStore.setState({ userSelectionRect: null, userSelectionActive: false, nodesSelectionActive: pointer.selection.nodeIds.length > 1 });
    setFlowNodes((cur) => applyNodeSelection(cur, pointer.selection));
    reportSelectionChange(pointer.selection, true);
    if (pointer.target.hasPointerCapture?.(pointer.pointerId)) pointer.target.releasePointerCapture(pointer.pointerId);
  }, [flowStore, reportSelectionChange, setFlowNodes]);

  const cancelNodeDrag = React.useCallback(() => {
    if (!nodeDragRef.current) return;
    cancelledNodeDragRef.current = true;
    const positions = new Map(externalFlowNodesRef.current.map((n) => [n.id, n.position]));
    setFlowNodes((cur) => cur.map((n) => (positions.has(n.id) ? { ...n, position: positions.get(n.id)! } : n)));
  }, [setFlowNodes]);

  React.useEffect(() => { if (isReadonly || editingDisabled) cancelNodeDrag(); }, [isReadonly, editingDisabled, cancelNodeDrag]);

  React.useEffect(() => {
    const cancelGestures = () => { cancelNodeDrag(); cancelMarqueeSelection(); };
    const cancelOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (nodeDragRef.current || (marqueePointerRef.current && flowStore.getState().userSelectionRect))) {
        e.preventDefault(); e.stopPropagation(); cancelGestures();
      }
    };
    const vis = () => { if (document.hidden) cancelGestures(); };
    window.addEventListener('blur', cancelGestures);
    window.addEventListener('pointercancel', cancelGestures);
    window.addEventListener('keydown', cancelOnEscape, true);
    document.addEventListener('visibilitychange', vis);
    return () => {
      window.removeEventListener('blur', cancelGestures);
      window.removeEventListener('pointercancel', cancelGestures);
      window.removeEventListener('keydown', cancelOnEscape, true);
      document.removeEventListener('visibilitychange', vis);
    };
  }, [cancelMarqueeSelection, cancelNodeDrag, flowStore]);

  const startNodeDrag = () => { if (!isReadonly && !editingDisabled) { cancelledNodeDragRef.current = false; nodeDragRef.current = true; } };
  const finishNodeDrag = (movedNodes: Array<{ id: string; position: XYPosition }>) => {
    nodeDragRef.current = false;
    if (isReadonly || editingDisabled || cancelledNodeDragRef.current) { cancelledNodeDragRef.current = false; return; }
    const origins = new Map(externalFlowNodesRef.current.map((n) => [n.id, n.position]));
    const positions = movedNodes.filter((n) => {
      const orig = origins.get(n.id);
      return orig && Number.isFinite(n.position.x) && Number.isFinite(n.position.y) && (n.position.x !== orig.x || n.position.y !== orig.y);
    }).map(({ id, position }) => ({ id, position }));
    if (positions.length) onPositionsCommit(positions);
  };

  const handleNodesChange = (changes: NodeChange<TopologyFlowNodeState>[]) => {
    onNodesChange(cancelledNodeDragRef.current ? changes.filter((c) => c.type !== 'position') : changes);
    if (keyboardMoveRef.current && !nodeDragRef.current) {
      finishNodeDrag(changes.flatMap((c) => (c.type === 'position' && c.position ? [{ id: c.id, position: c.position }] : [])));
    }
  };

  const handleConnect = (connection: Connection) => {
    if (canChangeConnections && connection.source && connection.target) onConnect({ source: connection.source, target: connection.target });
  };
  const handleNodeClick = (event: React.MouseEvent, node: { id: string }) => {
    if (!selectionRef.current.regionKey && (event.shiftKey || event.ctrlKey || event.metaKey)) return;
    reportSelectionChange({ edgeIds: [], nodeIds: [node.id] });
    onNodeActivate(node.id);
  };
  const handleEdgeClick = (event: React.MouseEvent, edge: { id: string }) => {
    if (!selectionRef.current.regionKey && (event.shiftKey || event.ctrlKey || event.metaKey)) return;
    setFlowNodes((cur) => cur.map((n) => ({ ...n, selected: false })));
    reportSelectionChange({ edgeIds: [edge.id], nodeIds: [] });
  };
  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (isReadonly || editingDisabled) return;
    event.preventDefault();
    const kind = event.dataTransfer.getData('application/x-topology-node-kind');
    if (isTopologyResourceKind(kind)) onAddNode(kind, findResourceInsertionPosition(nodes, screenToFlowPosition({ x: event.clientX, y: event.clientY })));
  };
  const handleResourceAddNode = (kind: TopologyResourceKind) => {
    if (isReadonly || editingDisabled) return;
    const bounds = canvasRef.current?.getBoundingClientRect();
    if (!bounds) { onAddNode(kind); return; }
    onAddNode(kind, findResourceInsertionPosition(nodes, screenToFlowPosition({ x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 })));
  };
  const handleMoveEnd = (nextViewport: TopologyViewport) => {
    if (pendingExternalViewportRef.current && hasSameViewport(pendingExternalViewportRef.current, nextViewport)) { pendingExternalViewportRef.current = null; return; }
    pendingExternalViewportRef.current = null;
    knownViewportRef.current = nextViewport;
    onViewportCommit(nextViewport);
  };
  const handleFullscreenToggle = async () => {
    const target = readFullscreenTarget();
    if (!target) return;
    try {
      if (document.fullscreenElement === target) await document.exitFullscreen();
      else await target.requestFullscreen();
    } catch { /* fullscreenchange updates actual state */ }
  };

  React.useEffect(() => {
    if (!pendingFitViewAfterLayoutRef.current || layoutFitRequestId === 0) return;
    const extPos = new Map(externalFlowNodes.map((n) => [n.id, n.position] as const));
    if (flowNodes.length !== externalFlowNodes.length || !flowNodes.every((n) => extPos.get(n.id)?.x === n.position.x && extPos.get(n.id)?.y === n.position.y)) return;
    pendingFitViewAfterLayoutRef.current = false;
    void fitView({ duration: 180, ...TOPOLOGY_FIT_VIEW_OPTIONS });
  }, [externalFlowNodes, fitView, flowNodes, layoutFitRequestId]);

  const handleLayoutAll = () => {
    if (isReadonly || editingDisabled) return;
    pendingFitViewAfterLayoutRef.current = true;
    const bounds = canvasRef.current?.getBoundingClientRect();
    onLayoutAll(bounds && bounds.width > 0 && bounds.height > 0 ? { width: bounds.width, height: bounds.height } : undefined);
    setLayoutFitRequestId((c) => c + 1);
  };

  React.useEffect(() => {
    if (isReadonly || editingDisabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== 'Delete' && event.key !== 'Backspace') || event.defaultPrevented || editingRegionKey !== null
        || workbenchRef.current?.closest('[hidden], [inert]') || isEditableKeyboardTarget(event.target)
        || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
      if (selectedRegion) {
        if (selectedRegion.kind === 'manual' && canEditRegions) { event.preventDefault(); removeRegion(selectedRegion); }
        return;
      }
      event.preventDefault();
      onDeleteSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isReadonly, editingDisabled, editingRegionKey, onDeleteSelection, selectedRegion, canEditRegions, regions, onRegionsChange]);

  const handleKeyboardShortcut = (event: React.KeyboardEvent<HTMLElement>) => {
    keyboardMoveRef.current = false;
    if (event.defaultPrevented || editingRegionKey !== null || isEditableKeyboardTarget(event.target)
      || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
    if (event.key === 'Escape') {
      setDrawingRegion(false); closeRegionSelection();
      if (isFullscreen) return;
      event.preventDefault();
      setFlowNodes((cur) => cur.map((n) => ({ ...n, selected: false })));
      reportSelectionChange({ edgeIds: [], nodeIds: [] }, true);
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault(); void fitView({ duration: 180, ...TOPOLOGY_FIT_VIEW_OPTIONS }); return;
    }
    if (isReadonly || editingDisabled) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) { if (canRedo) onRedo(); } else if (canUndo) onUndo();
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      if (canRedo) onRedo();
    }
  };

  return (
    <>
      <section
        className="topology-flow-workbench" data-connect-mode={isConnectMode ? 'true' : 'false'} data-mode={mode}
        data-testid="topology-flow-workbench" onKeyDown={handleKeyboardShortcut} ref={workbenchRef} tabIndex={0}
        onKeyDownCapture={(e) => {
          keyboardMoveRef.current = !isReadonly && !editingDisabled && e.key.startsWith('Arrow')
            && !isEditableKeyboardTarget(e.target) && e.target instanceof Element
            && Boolean(e.target.closest('.react-flow__node, .react-flow__nodesselection-rect'));
        }}
        onPointerDownCapture={(e) => {
          keyboardMoveRef.current = false;
          if (e.button === 0 && e.target instanceof HTMLElement && e.target.classList.contains('react-flow__pane')) {
            marqueePointerRef.current = { target: e.target, pointerId: e.pointerId, selection: selectionRef.current };
          }
        }}
        onPointerUpCapture={(e) => { if (marqueePointerRef.current?.pointerId === e.pointerId) marqueePointerRef.current = null; }}
        onPointerCancelCapture={(e) => { if (marqueePointerRef.current?.pointerId === e.pointerId) cancelMarqueeSelection(false); }}
        onLostPointerCapture={(e) => { if (marqueePointerRef.current?.pointerId === e.pointerId) cancelMarqueeSelection(); }}
      >
        <TopologyFlowToolbar
          toolbarRef={toolbarRef} isReadonly={isReadonly} canChangeConnections={canChangeConnections}
          canEditRegions={canEditRegions} editingDisabled={editingDisabled} regionsCount={regions.length}
          isConnectMode={isConnectMode} isDrawingRegion={isDrawingRegion} isFullscreen={isFullscreen}
          fullscreenLabel={fullscreenLabel} isMiniMapVisible={isMiniMapVisible} canUndo={canUndo} canRedo={canRedo}
          gestureHintOpen={gestureHintOpen} gestureHintId={gestureHintId} onGestureHintChange={setGestureHintOpen}
          onSelectMode={() => { setGestureHintOpen(false); setDrawingRegion(false); setConnectMode(false); }}
          onConnectMode={() => { setDrawingRegion(false); setConnectMode(true); }}
          onToggleDrawRegion={() => { setConnectMode(false); closeRegionSelection(); setDrawingRegion((v) => !v); }}
          onLayoutAll={handleLayoutAll} onUndo={onUndo} onRedo={onRedo}
          onFitView={() => void fitView({ duration: 180, ...TOPOLOGY_FIT_VIEW_OPTIONS })}
          onFullscreenToggle={() => void handleFullscreenToggle()}
          onToggleMiniMap={() => setIsMiniMapVisible((v) => !v)}
        />
        {mode !== 'layout' ? <TopologyFlowResourceRail disabled={isReadonly || editingDisabled} initialExpanded={nodes.length === 0} showContainer={showContainer} onAddNode={handleResourceAddNode} /> : null}
        <div className="topology-flow-canvas" data-testid="topology-flow-canvas" ref={canvasRef}>
          <ReactFlow
            defaultViewport={viewport ?? undefined} deleteKeyCode={null} edges={flowEdges} edgeTypes={topologyEdgeTypes}
            fitView={!viewport} fitViewOptions={TOPOLOGY_FIT_VIEW_OPTIONS} minZoom={0.1} nodes={flowNodes}
            nodesConnectable={canChangeConnections} nodesDraggable={!isReadonly && !editingDisabled && !isDrawingRegion}
            nodeTypes={topologyNodeTypes} onlyRenderVisibleElements onConnect={handleConnect}
            onDragOver={(e) => { if (!isReadonly && !editingDisabled) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
            onDrop={handleDrop} onMoveEnd={(_e, next) => handleMoveEnd(next)}
            onNodeDragStart={startNodeDrag} onNodeDragStop={(_e, _n, moved) => finishNodeDrag(moved)}
            onSelectionDragStart={startNodeDrag} onSelectionDragStop={(_e, moved) => finishNodeDrag(moved)}
            onEdgeClick={handleEdgeClick} onPaneClick={closeRegionSelection} onNodeClick={handleNodeClick}
            onNodesChange={handleNodesChange} onSelectionChange={handleSelectionChange}
            multiSelectionKeyCode={['Shift', 'Meta', 'Control']} panActivationKeyCode="Space" panOnDrag={!isDrawingRegion}
            selectionKeyCode={isConnectMode || isDrawingRegion ? null : 'Shift'} selectionOnDrag={false} selectionMode={SelectionMode.Partial}
          >
            <Background gap={20} size={1} />
            <TopologyNetworkRegions regions={visibleRegions} selectedKey={selectedRegionKey} editingKey={editingRegionKey}
              canEdit={canMoveRegions} toFlow={screenToFlowPosition} onSelect={selectRegion} onStartEdit={setEditingRegionKey}
              onFinishEdit={() => setEditingRegionKey(null)} onContentChange={(r, content) => updateRegion(r, { content })}
              onBoundsChange={updateRegion} onMoveStart={startRegionMove} onMovePreview={previewRegionMove} onMoveEnd={finishRegionMove} />
            <Controls showInteractive={false} />
            {isMiniMapVisible ? <MiniMap className="topology-flow-mini-map" pannable zoomable /> : null}
          </ReactFlow>
        </div>
        {isDrawingRegion ? <TopologyRegionDrawing toFlow={screenToFlowPosition} onDraw={createRegion} onCancel={() => setDrawingRegion(false)} /> : null}
      </section>
      {selectedRegion ? (
        <TopologyRegionProperties key={regionKey(selectedRegion)} region={selectedRegion} editable={canEditRegions}
          onChange={(patch) => updateRegion(selectedRegion, patch)} onRemove={() => removeRegion(selectedRegion)} onClose={closeRegionSelection} />
      ) : null}
    </>
  );
}

export function TopologyFlowCanvas(props: TopologyFlowCanvasProps) {
  return <ReactFlowProvider><TopologyFlowCanvasInner {...props} /></ReactFlowProvider>;
}
