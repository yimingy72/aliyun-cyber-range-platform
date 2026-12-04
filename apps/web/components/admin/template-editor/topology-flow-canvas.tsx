'use client';

import './topology-flow-vendor.css';
import { Button } from '@/components/ui/button';

import React from 'react';
import { MAX_TOPOLOGY_REGIONS, readTopologyRegions, type TopologyRegion, type TopologyRegionAppearance, type TopologyRegionBounds } from '@aliyun-cyber-range/scenario-runtime';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Connection,
  type NodeTypes,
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
import { TopologyRegionProperties } from './topology-region-properties';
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
  viewport: TopologyViewport | null;
  onAddNode: (kind: TopologyResourceKind, position?: XYPosition) => void;
  onConnect: (connection: { source: string; target: string }) => void;
  onDeleteSelection: () => void;
  onLayoutAll: (canvas?: TopologyLayoutSize) => void;
  onNodeActivate: (nodeId: string) => void;
  onPositionsCommit: (positions: NodePositionCommit[]) => void;
  onRedo: () => void;
  onSelectionChange: (selection: TopologySelection) => void;
  onUndo: () => void;
  onViewportCommit: (viewport: TopologyViewport) => void;
  selection: TopologySelection;
};

function isTopologyResourceKind(value: string): value is TopologyResourceKind {
  return value === 'router' || value === 'switch' || value === 'ecs';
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
  const canChangeConnections = mode === 'edit';
  const [connectMode, setConnectMode] = React.useState(false);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const fullscreenLabel = isReadonly ? (isFullscreen ? '退出全屏查看' : '全屏查看')
    : (isFullscreen ? '退出全屏编辑模式' : '进入全屏编辑模式');
  const [isMiniMapVisible, setIsMiniMapVisible] = React.useState(false);
  const [drawingRegion, setDrawingRegion] = React.useState(false);
  const selectedRegionKey = selection.regionKey ?? null;
  const canvasRef = React.useRef<HTMLDivElement>(null);
  const workbenchRef = React.useRef<HTMLElement>(null);
  const { fitView, screenToFlowPosition, setViewport } = useReactFlow();
  const canEditRegions = !isReadonly && Boolean(onRegionsChange);
  const isDrawingRegion = canEditRegions && drawingRegion;
  const isConnectMode = !isReadonly && !isDrawingRegion && connectMode;
  const topologyFlowNodes = React.useMemo(
    () => toFlowNodes(nodes, edges, isConnectMode),
    [edges, isConnectMode, nodes],
  );
  const externalFlowNodes = React.useMemo(
    () => applyNodeSelection(topologyFlowNodes, selection),
    [selection, topologyFlowNodes],
  );
  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState(externalFlowNodes);
  const canvasRegions = React.useMemo(() => buildCanvasRegions(fromFlowNodes(flowNodes), edges, regions), [flowNodes, edges, regions]);
  const selectedRegion = canvasRegions.find(region => regionKey(region) === selectedRegionKey);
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

        if (!shouldSyncPosition && !shouldSyncNodeData && !shouldSyncSelection) {
          return currentNode;
        }

        hasChanges = true;
        return {
          ...currentNode,
          ...(shouldSyncNodeData ? { data: externalNode.data, type: externalNode.type } : {}),
          ...(shouldSyncPosition ? { position: externalNode.position } : {}),
          ...(shouldSyncSelection ? { selected: externalNode.selected } : {}),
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

  function handleConnect(connection: Connection) {
    if (!isReadonly && connection.source && connection.target) {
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

  function selectRegion(region: Pick<TopologyRegion, 'id' | 'kind'>) {
    reportSelectionChange({ edgeIds: [], nodeIds: [], regionKey: regionKey(region) }, true);
  }

  function closeRegionSelection() {
    if (selectionRef.current.regionKey) reportSelectionChange({ edgeIds: [], nodeIds: [] }, true);
  }

  function updateRegion(region: CanvasRegion, patch: Partial<TopologyRegionAppearance & TopologyRegionBounds>) {
    if (!canEditRegions) return;
    const [next] = readTopologyRegions([{ ...region, ...patch }]);
    if (!next) return;
    const key = regionKey(next);
    const index = regions.findIndex(item => regionKey(item) === key);
    if (index < 0 && regions.length >= MAX_TOPOLOGY_REGIONS) return;
    onRegionsChange?.(index < 0 ? [...regions, next] : regions.map((item, i) => i === index ? next : item));
  }

  function removeRegion(region: CanvasRegion) {
    if (!canEditRegions) return;
    onRegionsChange?.(regions.filter(item => regionKey(item) !== regionKey(region)));
    if (region.kind === 'manual') closeRegionSelection();
  }

  function createRegion(bounds: TopologyRegionBounds) {
    if (!canEditRegions || regions.length >= MAX_TOPOLOGY_REGIONS) return;
    const region: TopologyRegion = {
      kind: 'manual', id: crypto.randomUUID(), title: '手绘区域',
      color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', ...bounds,
    };
    onRegionsChange?.([...regions, region]);
    setDrawingRegion(false);
    selectRegion(region);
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
    if (isReadonly) {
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
    if (isReadonly) {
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
    knownViewportRef.current = nextViewport;

    if (
      pendingExternalViewportRef.current
      && hasSameViewport(pendingExternalViewportRef.current, nextViewport)
    ) {
      pendingExternalViewportRef.current = null;
      return;
    }

    pendingExternalViewportRef.current = null;
    onViewportCommit(nextViewport);
  }

  function handleDragOver(event: React.DragEvent<HTMLDivElement>) {
    if (isReadonly) {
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
    pendingFitViewAfterLayoutRef.current = true;
    const bounds = canvasRef.current?.getBoundingClientRect();
    onLayoutAll(bounds && bounds.width > 0 && bounds.height > 0 ? { width: bounds.width, height: bounds.height } : undefined);
    setLayoutFitRequestId((current) => current + 1);
  }

  React.useEffect(() => {
    if (isReadonly) {
      return;
    }

    function handleWindowKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Delete' && event.key !== 'Backspace') {
        return;
      }

      if (
        event.defaultPrevented ||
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
  }, [isReadonly, onDeleteSelection, selectedRegion, canEditRegions, regions, onRegionsChange]);

  function handleKeyboardShortcut(event: React.KeyboardEvent<HTMLElement>) {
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

    if (isReadonly || isEditableKeyboardTarget(event.target)) {
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) {
        onRedo();
      } else {
        onUndo();
      }
      return;
    }

    if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      fitView({ duration: 180, ...topologyFitViewOptions });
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
      ref={workbenchRef}
      tabIndex={0}
    >
      <div className="topology-flow-toolbar" data-testid="topology-flow-toolbar">
        {!isReadonly ? (
          <>
            <Button variant="ghost"
              aria-label="选择模式"
              aria-pressed={!isConnectMode && !isDrawingRegion}
              className="topology-flow-tool-button"
              data-active={!isConnectMode && !isDrawingRegion ? 'true' : 'false'}
              onClick={() => { setDrawingRegion(false); setConnectMode(false); }}
              title="选择模式"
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
              aria-label="绘制区域" aria-pressed={isDrawingRegion}
              data-active={isDrawingRegion ? 'true' : 'false'}
              className="topology-flow-tool-button" type="button"
              disabled={regions.length >= MAX_TOPOLOGY_REGIONS}
              title="绘制区域：拖拽框选，或按 Enter 添加默认区域"
              onClick={() => { setConnectMode(false); closeRegionSelection(); setDrawingRegion(value => !value); }}>
              <SquareDashed aria-hidden="true" />
            </Button>}
            <Button variant="ghost"
              aria-label="全部自动布局"
              className="topology-flow-tool-button"
              onClick={handleLayoutAll}
              title="按网络区域自动布局，保留每台多网卡主机的唯一节点"
              type="button"
            >
              <LayoutGrid aria-hidden="true" />
            </Button>
            <Button variant="ghost"
              aria-label="撤销"
              className="topology-flow-tool-button"
              onClick={onUndo}
              title="撤销"
              type="button"
            >
              <Undo2 aria-hidden="true" />
            </Button>
            <Button variant="ghost"
              aria-label="重做"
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
      </div>
      {mode !== 'layout' && <TopologyFlowResourceRail
        disabled={isReadonly}
        initialExpanded={nodes.length === 0}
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
          nodesDraggable={!isReadonly}
          nodeTypes={topologyNodeTypes}
          onlyRenderVisibleElements
          onConnect={handleConnect}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          onMoveEnd={(_event, nextViewport) => handleMoveEnd(nextViewport)}
          onNodeDragStop={(_event, _node, movedNodes) => {
            if (!isReadonly) {
              onPositionsCommit(movedNodes.map((node) => ({ id: node.id, position: node.position })));
            }
          }}
          onEdgeClick={handleEdgeClick}
          onPaneClick={closeRegionSelection}
          onNodeClick={handleNodeClick}
          onNodesChange={onNodesChange}
          onSelectionChange={handleSelectionChange}
          multiSelectionKeyCode="Shift"
          panActivationKeyCode="Space"
          panOnDrag={isConnectMode ? [1] : [0, 1]}
          selectionOnDrag={false}
        >
          <Background gap={20} size={1} />
          <TopologyNetworkRegions regions={canvasRegions} selectedKey={selectedRegionKey} canEdit={canEditRegions}
            toFlow={screenToFlowPosition} onSelect={selectRegion} onBoundsChange={updateRegion} />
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
      <Button variant="ghost"
        aria-label={isMiniMapVisible ? '隐藏导航图' : '显示导航图'}
        aria-pressed={isMiniMapVisible}
        className="topology-flow-mini-map-toggle"
        onClick={() => setIsMiniMapVisible((visible) => !visible)}
        title={isMiniMapVisible ? '隐藏导航图' : '显示导航图'}
        type="button"
      >
        <MapIcon aria-hidden="true" />
      </Button>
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
