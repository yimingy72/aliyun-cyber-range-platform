'use client';
import { createClientUuid } from '@/lib/client-uuid';

import './topology-flow-vendor.css';
import { Button } from '@/components/ui/button';

import React from 'react';
import { MAX_TOPOLOGY_REGIONS, readTopologyRegions, type TopologyRegion, type TopologyRegionBounds } from '@aliyun-cyber-range/scenario-runtime';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  getViewportForBounds,
  useNodesState,
  useReactFlow,
  useStoreApi,
  type Connection,
  type NodeTypes,
  type NodeChange,
  type OnSelectionChangeParams,
  type XYPosition,
} from '@xyflow/react';
import {
  GitBranch,
  LayoutGrid,
  Map as MapIcon,
  Maximize,
  Maximize2,
  Minimize2,
  MousePointer2,
  Redo2,
  SquareDashed,
  Undo2,
} from 'lucide-react';

import { fromFlowNodes, toFlowEdges, toFlowNodes } from './topology-flow-adapter';
import { TopologyNetworkEdge } from './topology-network-edge';
import { buildCanvasRegions, regionKey, TopologyNetworkRegions, type CanvasRegion } from './topology-network-regions';
import { TopologyRegionDrawing } from './topology-region-drawing';
import { TopologyRegionProperties, type RegionPatch } from './topology-region-properties';
import { TopologyFlowNode } from './topology-flow-node';
import {
  TopologyFlowResourceRail,
  type TopologyResourceKind,
} from './topology-flow-resource-rail';
import type { TemplateEdge } from './template-editor-screen';
import { hasSameTopologySelection } from './topology-flow-types';
import type {
  TopologyFlowNode as TopologyFlowNodeState,
  TopologySelection,
  TopologyViewport,
} from './topology-flow-types';
import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TopologyLayoutSize } from './topology-flow-layout';

const topologyNodeTypes = {
  'topology-router': TopologyFlowNode,
  'topology-switch': TopologyFlowNode,
  'topology-ecs': TopologyFlowNode,
  'topology-container': TopologyFlowNode,
} satisfies NodeTypes;

const topologyFitViewOptions = {
  maxZoom: 1.2,
  padding: 0.2,
} as const;
const topologyEdgeTypes = { 'topology-network': TopologyNetworkEdge };
const resourceNodeFootprint = { height: 96, width: 208 };
const resourcePlacementStep = { x: 240, y: 144 };
const emptyRegions: TopologyRegion[] = [];

type NodePositionCommit = {
  id: string;
  position: XYPosition;
};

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

function isTopologyResourceKind(value: string): value is TopologyResourceKind {
  return value === 'router' || value === 'switch' || value === 'ecs' || value === 'container';
}


function isEditableKeyboardTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  const tagName = target.tagName;
  return tagName === 'INPUT'
    || tagName === 'TEXTAREA'
    || tagName === 'SELECT'
    || target.isContentEditable;
}

function hasSameViewport(
  left: TopologyViewport | null,
  right: TopologyViewport | null,
) {
  return left === right
    || (left?.x === right?.x && left?.y === right?.y && left?.zoom === right?.zoom);
}

function applyNodeSelection(
  nodes: TopologyFlowNodeState[],
  selection: TopologySelection,
) {
  const selectedNodeIds = new Set(selection.nodeIds);

  return nodes.map((node) => ({
    ...node,
    selected: selectedNodeIds.has(node.id),
  }));
}

function doesResourcePlacementOverlap(
  position: XYPosition,
  existingPosition: XYPosition,
) {
  return position.x < existingPosition.x + resourceNodeFootprint.width
    && position.x + resourceNodeFootprint.width > existingPosition.x
    && position.y < existingPosition.y + resourceNodeFootprint.height
    && position.y + resourceNodeFootprint.height > existingPosition.y;
}

function findResourceInsertionPosition(nodes: TemplateNode[], preferredPosition: XYPosition) {
  const existingPositions = nodes.flatMap((node) => node.position ? [node.position] : []);

  for (let ring = 0; ring <= existingPositions.length + 1; ring += 1) {
    const cardinalOffsets = ring === 0
      ? [{ column: 0, row: 0 }]
      : [
          { column: ring, row: 0 },
          { column: 0, row: ring },
          { column: -ring, row: 0 },
          { column: 0, row: -ring },
        ];

    for (const { column, row } of cardinalOffsets) {
      const candidate = {
        x: preferredPosition.x + column * resourcePlacementStep.x,
        y: preferredPosition.y + row * resourcePlacementStep.y,
      };

      if (!existingPositions.some((position) => doesResourcePlacementOverlap(candidate, position))) {
        return candidate;
      }
    }

    for (let row = -ring; row <= ring; row += 1) {
      for (let column = -ring; column <= ring; column += 1) {
        if (
          ring === 0
          || (Math.abs(row) !== ring && Math.abs(column) !== ring)
          || row === 0
          || column === 0
        ) {
          continue;
        }

        const candidate = {
          x: preferredPosition.x + column * resourcePlacementStep.x,
          y: preferredPosition.y + row * resourcePlacementStep.y,
        };

        if (!existingPositions.some((position) => doesResourcePlacementOverlap(candidate, position))) {
          return candidate;
        }
      }
    }
  }

  return preferredPosition;
}

function TopologyFlowCanvasInner({
  edges,
  regions = emptyRegions,
  onRegionsChange,
  fullscreenTargetSelector = '.template-editor-grid',
  mode = 'edit',
  editingDisabled = false,
  showContainer = false,
  canUndo = true,
  canRedo = true,
  nodes,
  onAddNode,
  onConnect,
  onDeleteSelection,
  onLayoutAll,
  onNodeActivate,
  onPositionsCommit,
  onRedo,
  onSelectionChange,
  onUndo,
  onViewportCommit,
  selection,
  viewport,
}: TopologyFlowCanvasProps) {
  const isReadonly = mode === 'readonly';
  const canChangeConnections = mode === 'edit' && !editingDisabled;
  const [connectMode, setConnectMode] = React.useState(false);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const fullscreenLabel = isReadonly ? (isFullscreen ? '退出全屏查看' : '全屏查看')
    : (isFullscreen ? '退出全屏编辑模式' : '进入全屏编辑模式');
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
    const workbench = workbenchRef.current;
    const toolbar = toolbarRef.current;
    if (!workbench || !toolbar) return;
    const updatePaletteClearance = () => {
      const rail = workbench.querySelector<HTMLElement>('.topology-resource-rail');
      const clearance = toolbar.offsetTop + toolbar.offsetHeight + 8 - (rail?.offsetTop ?? 0);
      workbench.style.setProperty('--topology-palette-top', `${Math.max(40, clearance)}px`);
      workbench.style.setProperty('--topology-toolbar-clearance', `${toolbar.offsetTop + toolbar.offsetHeight + 8}px`);
    };
    updatePaletteClearance();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updatePaletteClearance);
    observer.observe(toolbar);
    observer.observe(workbench);
    return () => observer.disconnect();
  }, [gestureHintOpen]);

  React.useEffect(() => {
    if (!gestureHintOpen) return;
    function closeHint(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setGestureHintOpen(false);
    }
    document.addEventListener('keydown', closeHint, true);
    return () => document.removeEventListener('keydown', closeHint, true);
  }, [gestureHintOpen]);
  const { fitView, getNodesBounds, screenToFlowPosition, setViewport } = useReactFlow();
  const flowStore = useStoreApi();
  const canEditRegions = !isReadonly && !editingDisabled && Boolean(onRegionsChange);
  const isDrawingRegion = canEditRegions && drawingRegion;
  const isConnectMode = canChangeConnections && !isDrawingRegion && connectMode;
  const canMoveRegions = !isReadonly && !editingDisabled && !isConnectMode && !isDrawingRegion;
  const topologyFlowNodes = React.useMemo(
    () => toFlowNodes(nodes, edges, isConnectMode),
    [edges, isConnectMode, nodes],
  );
  const externalFlowNodes = React.useMemo(
    () => applyNodeSelection(topologyFlowNodes, selection),
    [selection, topologyFlowNodes],
  );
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
    const currentRegions = new Map(canvasRegions.map(region => [regionKey(region), region]));
    // Keep the captured title in its original DOM order while mixed regions are hidden.
    return regionMoveRef.current.regions.flatMap(region => {
      const current = currentRegions.get(regionKey(region));
      return current ? [current] : regionKey(region) === regionKey(movingRegion) ? [movingRegion] : [];
    });
  }, [canvasRegions, movingRegion]);
  const selectedRegion = visibleRegions.find(region => regionKey(region) === selectedRegionKey);
  const routedFlowEdges = React.useMemo(() => toFlowEdges(nodes, edges), [nodes, edges]);
  const flowEdges = React.useMemo(() => {
    const selectedEdgeIds = new Set(selection.edgeIds);

    return routedFlowEdges.map((edge) => ({
      ...edge,
      selected: selectedEdgeIds.has(edge.id),
    }));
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
    const pendingSelection = pendingExternalSelectionRef.current;
    if (!pendingSelection) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      if (pendingExternalSelectionRef.current === pendingSelection) {
        pendingExternalSelectionRef.current = null;
      }
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [selection]);

  React.useEffect(() => {
    const shouldSyncTopology = syncedTopologyNodesRef.current !== nodes;
    const shouldSyncConnectMode = syncedConnectModeRef.current !== isConnectMode;
    const shouldSyncEdges = syncedEdgesRef.current !== edges;
    syncedTopologyNodesRef.current = nodes;
    syncedConnectModeRef.current = isConnectMode;
    syncedEdgesRef.current = edges;

    setFlowNodes((currentNodes) => {
      const currentNodesById = new Map(currentNodes.map((node) => [node.id, node]));
      let hasChanges = currentNodes.length !== externalFlowNodes.length;
      const nextNodes = externalFlowNodes.map((externalNode) => {
        const currentNode = currentNodesById.get(externalNode.id);

        if (!currentNode) {
          hasChanges = true;
          return externalNode;
        }

        const shouldSyncPosition = shouldSyncTopology
          && (
            currentNode.position.x !== externalNode.position.x
            || currentNode.position.y !== externalNode.position.y
          );
        const shouldSyncNodeData = (shouldSyncTopology || shouldSyncConnectMode || shouldSyncEdges)
          && (
            currentNode.type !== externalNode.type
            || currentNode.data.topologyNode !== externalNode.data.topologyNode
            || currentNode.data.connectMode !== externalNode.data.connectMode
            || currentNode.data.sourcePorts !== externalNode.data.sourcePorts
            || currentNode.data.targetPorts !== externalNode.data.targetPorts
          );
        const shouldSyncSelection = currentNode.selected !== externalNode.selected;
        const shouldSyncSize = currentNode.style?.width !== externalNode.style?.width
          || currentNode.style?.height !== externalNode.style?.height;

        if (!shouldSyncPosition && !shouldSyncNodeData && !shouldSyncSelection && !shouldSyncSize) {
          return currentNode;
        }

        hasChanges = true;
        return {
          ...currentNode,
          ...(shouldSyncNodeData ? { data: externalNode.data, type: externalNode.type } : {}),
          ...(shouldSyncPosition ? { position: externalNode.position } : {}),
          ...(shouldSyncSelection ? { selected: externalNode.selected } : {}),
          ...(shouldSyncSize ? { style: externalNode.style } : {}),
        };
      });

      return hasChanges ? nextNodes : currentNodes;
    });
  }, [externalFlowNodes, isConnectMode, nodes, setFlowNodes]);

  React.useEffect(() => {
    function syncFullscreenState() {
      setIsFullscreen(document.fullscreenElement === readFullscreenTarget());
    }

    syncFullscreenState();
    document.addEventListener('fullscreenchange', syncFullscreenState);

    return () => document.removeEventListener('fullscreenchange', syncFullscreenState);
  }, []);

  const initialNodesFittedRef = React.useRef(false);
  React.useEffect(() => {
    if (initialNodesFittedRef.current || flowNodes.length === 0) {
      return;
    }
    initialNodesFittedRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      const canvas = canvasRef.current;
      if (!canvas || canvas.clientWidth <= 0 || canvas.clientHeight <= 0) {
        if (!viewport) {
          void fitView({ duration: 0, ...topologyFitViewOptions });
        }
        return;
      }
      const nodeBounds = getNodesBounds(flowNodes);
      let minX = nodeBounds.x;
      let minY = nodeBounds.y;
      let maxX = nodeBounds.x + nodeBounds.width;
      let maxY = nodeBounds.y + nodeBounds.height;
      for (const region of canvasRegions) {
        minX = Math.min(minX, region.x);
        minY = Math.min(minY, region.y);
        maxX = Math.max(maxX, region.x + region.width);
        maxY = Math.max(maxY, region.y + region.height);
      }
      const combined = {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      };
      const needsFit =
        !viewport ||
        combined.x * viewport.zoom + viewport.x < 4 ||
        (combined.x + combined.width) * viewport.zoom + viewport.x > canvas.clientWidth - 4 ||
        combined.y * viewport.zoom + viewport.y < 4 ||
        (combined.y + combined.height) * viewport.zoom + viewport.y > canvas.clientHeight - 4;
      if (!needsFit) {
        return;
      }
      const fitted = getViewportForBounds(
        combined,
        canvas.clientWidth,
        canvas.clientHeight,
        0.1,
        topologyFitViewOptions.maxZoom,
        topologyFitViewOptions.padding,
      );
      pendingExternalViewportRef.current = fitted;
      knownViewportRef.current = fitted;
      void setViewport(fitted);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [canvasRegions, fitView, flowNodes, getNodesBounds, setViewport, viewport]);

  React.useEffect(() => {
    if (hasSameViewport(knownViewportRef.current, viewport)) {
      return;
    }

    knownViewportRef.current = viewport;

    if (viewport) {
      pendingExternalViewportRef.current = viewport;
      void setViewport(viewport);
      return;
    }

    pendingExternalViewportRef.current = null;
    void fitView({ duration: 180, ...topologyFitViewOptions });
  }, [fitView, setViewport, viewport]);

  const selectedNodeId = selection.nodeIds.length === 1 ? selection.nodeIds[0] : null;
  const previousCanvasSize = React.useRef<TopologyLayoutSize | null>(null);
  React.useEffect(() => {
    const canvas = canvasRef.current;
    const toolbar = toolbarRef.current;
    if (!canvas || !toolbar || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!canvas.clientWidth || !canvas.clientHeight) return;
      const previous = previousCanvasSize.current;
      previousCanvasSize.current = { width: canvas.clientWidth, height: canvas.clientHeight };
      if (!selectedNodeId || nodeDragRef.current || regionMoveRef.current) return;
      const node = externalFlowNodesRef.current.find(candidate => candidate.id === selectedNodeId);
      if (!node) return;
      const [offsetX, offsetY, zoom] = flowStore.getState().transform;
      const current = { x: offsetX, y: offsetY, zoom };
      let target = current;
      if (previous && (previous.width !== canvas.clientWidth || previous.height !== canvas.clientHeight)) {
        const bounds = getNodesBounds(externalFlowNodesRef.current);
        const fit = (size: TopologyLayoutSize) => getViewportForBounds(bounds, size.width, size.height, 0.1,
          topologyFitViewOptions.maxZoom, topologyFitViewOptions.padding);
        const previousFit = fit(previous);
        const fitted = Math.abs(previousFit.zoom - zoom) < 0.001 && Math.abs(previousFit.x - offsetX) < 1 && Math.abs(previousFit.y - offsetY) < 1;
        target = fitted ? fit(previousCanvasSize.current) : {
          x: offsetX + (canvas.clientWidth - previous.width) / 2,
          y: offsetY + (canvas.clientHeight - previous.height) / 2,
          zoom,
        };
      }
      const controls = canvas.querySelector<HTMLElement>('.react-flow__controls');
      const top = Math.max(8, toolbar.offsetTop + toolbar.offsetHeight - canvas.offsetTop + 8);
      const left = controls && controls.offsetWidth < controls.offsetHeight ? controls.offsetLeft + controls.offsetWidth + 8 : 8;
      const bottom = controls && controls.offsetWidth >= controls.offsetHeight ? controls.offsetTop - 8 : canvas.clientHeight - 24;
      const width = canvas.clientWidth - left - 8;
      const height = bottom - top;
      const nodeWidth = Number(node.style?.width);
      const nodeHeight = Number(node.style?.height);
      if (!nodeWidth || !nodeHeight || width <= 0 || height <= 0) return;
      const nextZoom = Math.max(0.1, Math.min(target.zoom, width / nodeWidth, height / nodeHeight));
      const next = {
        x: Math.max(left - node.position.x * nextZoom, Math.min(target.x, left + width - (node.position.x + nodeWidth) * nextZoom)),
        y: Math.max(top - node.position.y * nextZoom, Math.min(target.y, bottom - (node.position.y + nodeHeight) * nextZoom)),
        zoom: nextZoom,
      };
      if (hasSameViewport(next, current)) return;
      pendingExternalViewportRef.current = next;
      void setViewport(next);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [flowStore, getNodesBounds, selectedNodeId, setViewport]);

  function handleConnect(connection: Connection) {
    if (canChangeConnections && connection.source && connection.target) {
      onConnect({ source: connection.source, target: connection.target });
    }
  }

  const reportSelectionChange = React.useCallback((nextSelection: TopologySelection, force = false) => {
    if (!force && hasSameTopologySelection(selectionRef.current, nextSelection)) {
      return;
    }

    onSelectionChangeRef.current(nextSelection);
  }, []);

  const handleSelectionChange = React.useCallback(({ nodes: selectedNodes, edges: selectedEdges }: OnSelectionChangeParams) => {
    const nextSelection = {
      edgeIds: selectedEdges.map((edge) => edge.id),
      nodeIds: selectedNodes.map((node) => node.id),
    };
    const pendingExternalSelection = pendingExternalSelectionRef.current;

    if (pendingExternalSelection) {
      if (hasSameTopologySelection({ ...pendingExternalSelection, regionKey: undefined }, nextSelection)) {
        pendingExternalSelectionRef.current = null;
      }
      return;
    }

    if (selectionRef.current.regionKey && nextSelection.nodeIds.length === 0 && nextSelection.edgeIds.length === 0) return;
    reportSelectionChange(nextSelection);
  }, [reportSelectionChange]);

  React.useEffect(() => {
    if (editingRegionKey && editingRegionKey !== selectedRegionKey) {
      setEditingRegionKey(null);
    }
  }, [editingRegionKey, selectedRegionKey]);

  function selectRegion(region: Pick<TopologyRegion, 'id' | 'kind'>) {
    const nextKey = regionKey(region);
    if (editingRegionKey && editingRegionKey !== nextKey) setEditingRegionKey(null);
    reportSelectionChange({ edgeIds: [], nodeIds: [], regionKey: nextKey }, true);
  }

  function closeRegionSelection() {
    setEditingRegionKey(null);
    if (selectionRef.current.regionKey) reportSelectionChange({ edgeIds: [], nodeIds: [] }, true);
  }

  function updateRegion(region: CanvasRegion, patch: RegionPatch) {
    if (!canEditRegions) return;
    const key = regionKey(region);
    const index = regions.findIndex(item => regionKey(item) === key);
    const existing = index >= 0 ? regions[index] : undefined;
    const patchingBounds = 'x' in patch || 'y' in patch || 'width' in patch || 'height' in patch;
    const baseCandidate = region.kind === 'network'
      ? {
          kind: 'network' as const,
          id: region.id,
          title: region.title,
          color: region.color,
          borderStyle: region.borderStyle,
          fill: region.fill,
          ...(region.hasCustomBounds || patchingBounds
            ? { x: region.x, y: region.y, width: region.width, height: region.height }
            : {}),
          ...patch,
        }
      : {
          kind: 'manual' as const,
          id: region.id,
          title: region.title,
          color: region.color,
          borderStyle: region.borderStyle,
          fill: region.fill,
          x: region.x,
          y: region.y,
          width: region.width,
          height: region.height,
          ...(region.content !== undefined ? { content: region.content } : {}),
          ...patch,
        };
    const [next] = readTopologyRegions([baseCandidate]);
    if (!next) return;
    if (existing && JSON.stringify(existing) === JSON.stringify(next)) return;
    if (!existing && next.kind === 'network' && region.defaultAppearance) {
      const sameAppearance = next.title === region.defaultAppearance.title
        && next.color === region.defaultAppearance.color
        && next.borderStyle === region.defaultAppearance.borderStyle
        && next.fill === region.defaultAppearance.fill;
      const sameBounds = next.x === undefined || (
        region.minBounds
        && next.x === region.minBounds.x
        && next.y === region.minBounds.y
        && next.width === region.minBounds.width
        && next.height === region.minBounds.height
      );
      if (sameAppearance && sameBounds) return;
    }
    if (index < 0 && regions.length >= MAX_TOPOLOGY_REGIONS) return;
    onRegionsChange?.(index < 0 ? [...regions, next] : regions.map((item, i) => i === index ? next : item));
  }

  function removeRegion(region: CanvasRegion) {
    if (!canEditRegions) return;
    setEditingRegionKey(null);
    const key = regionKey(region);
    if (!regions.some(item => regionKey(item) === key)) return;
    onRegionsChange?.(regions.filter(item => regionKey(item) !== key));
    if (region.kind === 'manual') closeRegionSelection();
  }

  function createRegion(bounds: TopologyRegionBounds) {
    if (!canEditRegions || regions.length >= MAX_TOPOLOGY_REGIONS) return;
    const region: TopologyRegion = {
      kind: 'manual', id: createClientUuid(), title: '画布说明',
      color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', ...bounds,
    };
    onRegionsChange?.([...regions, region]);
    setDrawingRegion(false);
    selectRegion(region);
    setEditingRegionKey(regionKey(region));
  }

  function startRegionMove(region: CanvasRegion) {
    if (!canMoveRegions) return;
    const memberIds = new Set(region.nodeIds);
    regionMoveRef.current = { nodes: flowNodes.filter(node => memberIds.has(node.id)), regions: canvasRegions };
    setMovingRegion(region);
  }

  function previewRegionMove(delta: XYPosition) {
    const gesture = regionMoveRef.current;
    if (!gesture) return;
    const originalPositions = new Map(gesture.nodes.map(node => [node.id, node.position]));
    setFlowNodes(current => current.map(node => {
      const position = originalPositions.get(node.id);
      return position ? { ...node, position: { x: position.x + delta.x, y: position.y + delta.y } } : node;
    }));
  }

  function finishRegionMove(region: CanvasRegion, bounds: TopologyRegionBounds | null) {
    const gesture = regionMoveRef.current;
    regionMoveRef.current = null;
    setMovingRegion(null);
    if (!gesture) return;
    if (!bounds || !canMoveRegions) {
      const originalPositions = new Map(gesture.nodes.map(node => [node.id, node.position]));
      setFlowNodes(current => current.map(node => originalPositions.has(node.id)
        ? { ...node, position: originalPositions.get(node.id)! } : node));
      return;
    }
    const delta = { x: bounds.x - region.x, y: bounds.y - region.y };
    const positions = gesture.nodes.map(node => ({ id: node.id, position: {
      x: node.position.x + delta.x, y: node.position.y + delta.y,
    } }));
    if (region.kind === 'manual') {
      onPositionsCommit(positions, regions.map(item => regionKey(item) === regionKey(region) ? { ...item, ...bounds } : item));
    } else if (positions.length) {
      const key = regionKey(region);
      const existing = regions.find(item => regionKey(item) === key);
      if (existing && existing.kind === 'network' && typeof existing.x === 'number' && typeof existing.y === 'number') {
        const nextRegions = regions.map(item => regionKey(item) === key
          ? { ...item, x: existing.x! + delta.x, y: existing.y! + delta.y }
          : item);
        onPositionsCommit(positions, nextRegions);
      } else {
        onPositionsCommit(positions);
      }
    }
  }

  const cancelMarqueeSelection = React.useCallback((notifyPane = true) => {
    const pointer = marqueePointerRef.current;
    marqueePointerRef.current = null;
    if (!pointer || !flowStore.getState().userSelectionRect) return;
    // Notify the pane so React Flow also stops its selection auto-pan loop.
    if (notifyPane) pointer.target.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: pointer.pointerId }));
    flowStore.setState({ userSelectionRect: null, userSelectionActive: false, nodesSelectionActive: pointer.selection.nodeIds.length > 1 });
    setFlowNodes(current => applyNodeSelection(current, pointer.selection));
    reportSelectionChange(pointer.selection, true);
    if (pointer.target.hasPointerCapture?.(pointer.pointerId)) pointer.target.releasePointerCapture(pointer.pointerId);
  }, [flowStore, reportSelectionChange, setFlowNodes]);

  const cancelNodeDrag = React.useCallback(() => {
    if (!nodeDragRef.current) return;
    cancelledNodeDragRef.current = true;
    const positions = new Map(externalFlowNodesRef.current.map(node => [node.id, node.position]));
    setFlowNodes(current => current.map(node => positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node));
  }, [setFlowNodes]);

  React.useEffect(() => {
    if (isReadonly || editingDisabled) cancelNodeDrag();
  }, [isReadonly, editingDisabled, cancelNodeDrag]);

  React.useEffect(() => {
    function cancelGestures() {
      cancelNodeDrag();
      cancelMarqueeSelection();
    }
    function cancelOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && (nodeDragRef.current || (marqueePointerRef.current && flowStore.getState().userSelectionRect))) {
        event.preventDefault();
        event.stopPropagation();
        cancelGestures();
      }
    }
    function visibilityChange() {
      if (document.hidden) cancelGestures();
    }
    window.addEventListener('blur', cancelGestures);
    window.addEventListener('pointercancel', cancelGestures);
    window.addEventListener('keydown', cancelOnEscape, true);
    document.addEventListener('visibilitychange', visibilityChange);
    return () => {
      window.removeEventListener('blur', cancelGestures);
      window.removeEventListener('pointercancel', cancelGestures);
      window.removeEventListener('keydown', cancelOnEscape, true);
      document.removeEventListener('visibilitychange', visibilityChange);
    };
  }, [cancelMarqueeSelection, cancelNodeDrag, flowStore]);

  function startNodeDrag() {
    if (isReadonly || editingDisabled) return;
    cancelledNodeDragRef.current = false;
    nodeDragRef.current = true;
  }

  function finishNodeDrag(movedNodes: Array<{ id: string; position: XYPosition }>) {
    nodeDragRef.current = false;
    if (isReadonly || editingDisabled || cancelledNodeDragRef.current) {
      cancelledNodeDragRef.current = false;
      return;
    }
    const originalPositions = new Map(externalFlowNodesRef.current.map(node => [node.id, node.position]));
    const positions = movedNodes.filter(node => {
      const original = originalPositions.get(node.id);
      return original && Number.isFinite(node.position.x) && Number.isFinite(node.position.y)
        && (node.position.x !== original.x || node.position.y !== original.y);
    }).map(({ id, position }) => ({ id, position }));
    if (positions.length) onPositionsCommit(positions);
  }

  function handleNodesChange(changes: NodeChange<TopologyFlowNodeState>[]) {
    onNodesChange(cancelledNodeDragRef.current ? changes.filter(change => change.type !== 'position') : changes);
    if (keyboardMoveRef.current && !nodeDragRef.current) {
      finishNodeDrag(changes.flatMap(change => change.type === 'position' && change.position
        ? [{ id: change.id, position: change.position }] : []));
    }
  }

  function handleNodeClick(event: React.MouseEvent, node: { id: string }) {
    if (!selectionRef.current.regionKey && (event.shiftKey || event.ctrlKey || event.metaKey)) {
      return;
    }

    reportSelectionChange({
      edgeIds: [],
      nodeIds: [node.id],
    });
    onNodeActivate(node.id);
  }

  function handleEdgeClick(event: React.MouseEvent, edge: { id: string }) {
    if (!selectionRef.current.regionKey && (event.shiftKey || event.ctrlKey || event.metaKey)) {
      return;
    }

    setFlowNodes((currentNodes) => currentNodes.map((node) => ({ ...node, selected: false })));
    reportSelectionChange({
      edgeIds: [edge.id],
      nodeIds: [],
    });
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    if (isReadonly || editingDisabled) {
      return;
    }

    event.preventDefault();

    const kind = event.dataTransfer.getData('application/x-topology-node-kind');
    if (!isTopologyResourceKind(kind)) {
      return;
    }

    onAddNode(
      kind,
      findResourceInsertionPosition(nodes, screenToFlowPosition({ x: event.clientX, y: event.clientY })),
    );
  }

  function handleResourceAddNode(kind: TopologyResourceKind) {
    if (isReadonly || editingDisabled) {
      return;
    }

    const bounds = canvasRef.current?.getBoundingClientRect();

    if (!bounds) {
      onAddNode(kind);
      return;
    }

    const preferredPosition = screenToFlowPosition({
      x: bounds.left + bounds.width / 2,
      y: bounds.top + bounds.height / 2,
    });
    onAddNode(kind, findResourceInsertionPosition(nodes, preferredPosition));
  }

  function handleMoveEnd(nextViewport: TopologyViewport) {
    if (
      pendingExternalViewportRef.current
      && hasSameViewport(pendingExternalViewportRef.current, nextViewport)
    ) {
      pendingExternalViewportRef.current = null;
      return;
    }

    pendingExternalViewportRef.current = null;
    knownViewportRef.current = nextViewport;
    onViewportCommit(nextViewport);
  }

  function handleDragOver(event: React.DragEvent<HTMLDivElement>) {
    if (isReadonly || editingDisabled) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }

  function readFullscreenTarget() {
    const workbench = workbenchRef.current;

    return workbench?.closest<HTMLElement>(fullscreenTargetSelector) ?? workbench;
  }

  async function handleFullscreenToggle() {
    const fullscreenTarget = readFullscreenTarget();
    if (!fullscreenTarget) {
      return;
    }

    try {
      if (document.fullscreenElement === fullscreenTarget) {
        await document.exitFullscreen();
      } else {
        await fullscreenTarget.requestFullscreen();
      }
    } catch {
      // The browser is the source of truth; fullscreenchange updates the actual state.
    }
  }

  React.useEffect(() => {
    if (!pendingFitViewAfterLayoutRef.current || layoutFitRequestId === 0) {
      return;
    }

    const externalPositions = new Map(
      externalFlowNodes.map((node) => [node.id, node.position] as const),
    );
    const hasSyncedLayoutPositions = flowNodes.length === externalFlowNodes.length
      && flowNodes.every((node) => {
        const position = externalPositions.get(node.id);

        return position != null
          && node.position.x === position.x
          && node.position.y === position.y;
      });

    if (!hasSyncedLayoutPositions) {
      return;
    }

    pendingFitViewAfterLayoutRef.current = false;
    fitView({ duration: 180, ...topologyFitViewOptions });
  }, [externalFlowNodes, fitView, flowNodes, layoutFitRequestId]);

  function handleLayoutAll() {
    if (isReadonly || editingDisabled) return;
    pendingFitViewAfterLayoutRef.current = true;
    const bounds = canvasRef.current?.getBoundingClientRect();
    onLayoutAll(bounds && bounds.width > 0 && bounds.height > 0 ? { width: bounds.width, height: bounds.height } : undefined);
    setLayoutFitRequestId((current) => current + 1);
  }

  React.useEffect(() => {
    if (isReadonly || editingDisabled) {
      return;
    }

    function handleWindowKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Delete' && event.key !== 'Backspace') {
        return;
      }

      if (
        event.defaultPrevented ||
        editingRegionKey !== null ||
        workbenchRef.current?.closest('[hidden], [inert]') ||
        isEditableKeyboardTarget(event.target) ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) {
        return;
      }

      if (selectedRegion) {
        if (selectedRegion.kind === 'manual' && canEditRegions) {
          event.preventDefault();
          removeRegion(selectedRegion);
        }
        return;
      }
      event.preventDefault();
      onDeleteSelection();
    }

    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, [isReadonly, editingDisabled, editingRegionKey, onDeleteSelection, selectedRegion, canEditRegions, regions, onRegionsChange]);

  function handleKeyboardShortcut(event: React.KeyboardEvent<HTMLElement>) {
    keyboardMoveRef.current = false;
    if (event.defaultPrevented || editingRegionKey !== null || isEditableKeyboardTarget(event.target)
      || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
    if (event.key === 'Escape') {
      setDrawingRegion(false);
      closeRegionSelection();
      if (isFullscreen) {
        return;
      }

      event.preventDefault();
      setFlowNodes((currentNodes) => currentNodes.map((node) => ({ ...node, selected: false })));
      reportSelectionChange({ edgeIds: [], nodeIds: [] }, true);
      return;
    }

    if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      fitView({ duration: 180, ...topologyFitViewOptions });
      return;
    }

    if (isReadonly || editingDisabled) return;

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) {
        if (canRedo) onRedo();
      } else if (canUndo) {
        onUndo();
      }
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      if (canRedo) onRedo();
      return;
    }

  }

  return (
    <>
    <section
      className="topology-flow-workbench"
      data-connect-mode={isConnectMode ? 'true' : 'false'}
      data-mode={mode}
      data-testid="topology-flow-workbench"
      onKeyDown={handleKeyboardShortcut}
      onKeyDownCapture={event => {
        keyboardMoveRef.current = !isReadonly && !editingDisabled && event.key.startsWith('Arrow')
          && !isEditableKeyboardTarget(event.target) && event.target instanceof Element
          && Boolean(event.target.closest('.react-flow__node, .react-flow__nodesselection-rect'));
      }}
      onPointerDownCapture={event => {
        keyboardMoveRef.current = false;
        if (event.button === 0 && event.target instanceof HTMLElement && event.target.classList.contains('react-flow__pane')) {
          marqueePointerRef.current = { target: event.target, pointerId: event.pointerId, selection: selectionRef.current };
        }
      }}
      onPointerUpCapture={event => {
        if (marqueePointerRef.current?.pointerId === event.pointerId) marqueePointerRef.current = null;
      }}
      onPointerCancelCapture={event => {
        if (marqueePointerRef.current?.pointerId === event.pointerId) cancelMarqueeSelection(false);
      }}
      onLostPointerCapture={event => {
        if (marqueePointerRef.current?.pointerId === event.pointerId) cancelMarqueeSelection();
      }}
      ref={workbenchRef}
      tabIndex={0}
    >
      <div className="topology-flow-toolbar" data-testid="topology-flow-toolbar" role="toolbar" aria-label="拓扑工具" ref={toolbarRef}>
        {!isReadonly ? (
          <>
            <Button variant="ghost"
              aria-label="选择模式"
              aria-describedby={gestureHintOpen ? gestureHintId : undefined}
              aria-pressed={!isConnectMode && !isDrawingRegion}
              className="topology-flow-tool-button"
              data-active={!isConnectMode && !isDrawingRegion ? 'true' : 'false'}
              onFocus={() => setGestureHintOpen(true)}
              onBlur={() => setGestureHintOpen(false)}
              onPointerEnter={() => setGestureHintOpen(true)}
              onPointerLeave={() => setGestureHintOpen(false)}
              onClick={() => { setGestureHintOpen(false); setDrawingRegion(false); setConnectMode(false); }}
              type="button"
            >
              <MousePointer2 aria-hidden="true" />
            </Button>
            {canChangeConnections && <Button variant="ghost"
              aria-label="连线模式"
              aria-pressed={isConnectMode}
              className="topology-flow-tool-button"
              data-active={isConnectMode ? 'true' : 'false'}
              onClick={() => { setDrawingRegion(false); setConnectMode(true); }}
              title="连线模式"
              type="button"
            >
              <GitBranch aria-hidden="true" />
            </Button>}
            {canEditRegions && <Button variant="ghost"
              aria-label="说明画布" aria-pressed={isDrawingRegion}
              data-active={isDrawingRegion ? 'true' : 'false'}
              className="topology-flow-tool-button" type="button"
              disabled={editingDisabled || regions.length >= MAX_TOPOLOGY_REGIONS}
              title="说明画布：拖拽划定区域并输入说明，或按 Enter 添加"
              onClick={() => { setConnectMode(false); closeRegionSelection(); setDrawingRegion(value => !value); }}>
              <SquareDashed aria-hidden="true" />
            </Button>}
            <Button variant="ghost"
              aria-label="全部自动布局"
              disabled={editingDisabled}
              className="topology-flow-tool-button"
              onClick={handleLayoutAll}
              title="按网络区域自动布局，保留每台多网卡主机的唯一节点"
              type="button"
            >
              <LayoutGrid aria-hidden="true" />
            </Button>
            <Button variant="ghost"
              aria-label="撤销"
              disabled={editingDisabled || !canUndo}
              className="topology-flow-tool-button"
              onClick={onUndo}
              title="撤销"
              type="button"
            >
              <Undo2 aria-hidden="true" />
            </Button>
            <Button variant="ghost"
              aria-label="重做"
              disabled={editingDisabled || !canRedo}
              className="topology-flow-tool-button"
              onClick={onRedo}
              title="重做"
              type="button"
            >
              <Redo2 aria-hidden="true" />
            </Button>
          </>
        ) : null}
        <Button variant="ghost"
          aria-label="适应视图"
          className="topology-flow-tool-button"
          onClick={() => fitView({ duration: 180, ...topologyFitViewOptions })}
          title="适应视图"
          type="button"
        >
          <Maximize aria-hidden="true" />
        </Button>
        <Button variant="ghost"
          aria-label={fullscreenLabel}
          aria-pressed={isFullscreen}
          className="topology-flow-tool-button"
          data-active={isFullscreen ? 'true' : 'false'}
          onClick={() => void handleFullscreenToggle()}
          title={fullscreenLabel}
          type="button"
        >
          {isFullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
        </Button>
        <Button variant="ghost"
          aria-label={isMiniMapVisible ? '隐藏导航图' : '显示导航图'}
          aria-pressed={isMiniMapVisible}
          className="topology-flow-tool-button topology-flow-mini-map-toggle"
          data-active={isMiniMapVisible ? 'true' : 'false'}
          onClick={() => setIsMiniMapVisible((visible) => !visible)}
          title={isMiniMapVisible ? '隐藏导航图' : '显示导航图'}
          type="button"
        >
          <MapIcon aria-hidden="true" />
        </Button>
        {gestureHintOpen && <p className="topology-flow-gesture-hint" id={gestureHintId} role="tooltip">
          空白处左键拖动平移画布，按住 Shift 拖动框选。拖动区域标题可一起移动成员。
        </p>}
      </div>
      {mode !== 'layout' && <TopologyFlowResourceRail
        disabled={isReadonly || editingDisabled}
        initialExpanded={nodes.length === 0}
        showContainer={showContainer}
        onAddNode={handleResourceAddNode}
      />}
      <div className="topology-flow-canvas" data-testid="topology-flow-canvas" ref={canvasRef}>
        <ReactFlow
          defaultViewport={viewport ?? undefined}
          deleteKeyCode={null}
          edges={flowEdges}
          edgeTypes={topologyEdgeTypes}
          fitView={!viewport}
          fitViewOptions={topologyFitViewOptions}
          minZoom={0.1}
          nodes={flowNodes}
          nodesConnectable={canChangeConnections}
          nodesDraggable={!isReadonly && !editingDisabled && !isDrawingRegion}
          nodeTypes={topologyNodeTypes}
          onlyRenderVisibleElements
          onConnect={handleConnect}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          onMoveEnd={(_event, nextViewport) => handleMoveEnd(nextViewport)}
          onNodeDragStart={startNodeDrag}
          onNodeDragStop={(_event, _node, movedNodes) => finishNodeDrag(movedNodes)}
          onSelectionDragStart={startNodeDrag}
          onSelectionDragStop={(_event, movedNodes) => finishNodeDrag(movedNodes)}
          onEdgeClick={handleEdgeClick}
          onPaneClick={closeRegionSelection}
          onNodeClick={handleNodeClick}
          onNodesChange={handleNodesChange}
          onSelectionChange={handleSelectionChange}
          multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
          panActivationKeyCode="Space"
          panOnDrag={!isDrawingRegion}
          selectionKeyCode={isConnectMode || isDrawingRegion ? null : 'Shift'}
          selectionOnDrag={false}
          selectionMode={SelectionMode.Partial}
        >
          <Background gap={20} size={1} />
          <TopologyNetworkRegions regions={visibleRegions} selectedKey={selectedRegionKey}
            editingKey={editingRegionKey} canEdit={canMoveRegions}
            toFlow={screenToFlowPosition} onSelect={selectRegion}
            onStartEdit={setEditingRegionKey}
            onFinishEdit={() => setEditingRegionKey(null)}
            onContentChange={(region, content) => updateRegion(region, { content })}
            onBoundsChange={updateRegion}
            onMoveStart={startRegionMove} onMovePreview={previewRegionMove} onMoveEnd={finishRegionMove} />
          <Controls showInteractive={false} />
          {isMiniMapVisible ? (
            <MiniMap
              className="topology-flow-mini-map"
              pannable
              zoomable
            />
          ) : null}
        </ReactFlow>
      </div>
      {isDrawingRegion && <TopologyRegionDrawing toFlow={screenToFlowPosition} onDraw={createRegion}
        onCancel={() => setDrawingRegion(false)} />}
    </section>
    {selectedRegion && <TopologyRegionProperties key={regionKey(selectedRegion)} region={selectedRegion}
      editable={canEditRegions} onChange={patch => updateRegion(selectedRegion, patch)}
      onRemove={() => removeRegion(selectedRegion)} onClose={closeRegionSelection} />}
    </>
  );
}

export function TopologyFlowCanvas(props: TopologyFlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <TopologyFlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
