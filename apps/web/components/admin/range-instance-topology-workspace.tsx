'use client';

import './template-editor/topology-workbench.css';
import type { XYPosition } from '@xyflow/react';
import type { TopologyRegion } from '@aliyun-cyber-range/scenario-runtime';
import { useEffect } from 'react';

import { TopologyFlowCanvas } from './template-editor/topology-flow-canvas';
import type { TopologyResourceKind } from './template-editor/topology-flow-resource-rail';
import type { TemplateEdge } from './template-editor/template-editor-screen';
import { TemplatePropertyPanel } from './template-editor/template-property-panel';
import { NodePropertyTrigger, useNodePropertyPanel } from './template-editor/topology-property-panel-shell';
import type { TopologySelection, TopologyViewport } from './template-editor/topology-flow-types';
import type {
  CloudProvider,
  InstanceTypeAvailabilitySnapshot,
  OpenStackContainerImage,
  OpenStackDiscoveryPayload,
  PlatformImageAsset,
} from '../../lib/admin-types';
import type { TemplateNode } from '../../lib/scenario-graph';

type NodePositionCommit = {
  id: string;
  position: XYPosition;
};

type RangeInstanceTopologyWorkspaceProps = {
  nodes: TemplateNode[];
  edges: TemplateEdge[];
  regions?: TopologyRegion[];
  onRegionsChange?: (regions: TopologyRegion[]) => void;
  viewport?: TopologyViewport | null;
  selection?: TopologySelection;
  editable?: boolean;
  layoutOnly?: boolean;
  deployedNodeIds?: string[];
  linkedSwitchIdsByHostId?: Record<string, string[]>;
  platformImageAssets?: PlatformImageAsset[];
  cloudProvider?: CloudProvider;
  openStackFlavors?: OpenStackDiscoveryPayload['flavors'];
  openStackContainerImages?: OpenStackContainerImage[];
  instanceTypeAvailability?: InstanceTypeAvailabilitySnapshot | null;
  runtimeNodeStatus?: string | null;
  onAddNode?: (kind: TopologyResourceKind, position?: XYPosition) => void;
  onConnect?: (connection: { source: string; target: string }) => void;
  onDeleteSelection?: () => void;
  onLayoutAll?: () => void;
  onNodeActivate?: (nodeId: string) => void;
  onPositionsCommit?: (positions: NodePositionCommit[], regions?: TopologyRegion[]) => void;
  onRedo?: () => void;
  onSelectionChange?: (selection: TopologySelection) => void;
  onUndo?: () => void;
  onUpdateNode?: (nodeId: string, nextNode: TemplateNode) => void;
  onViewportCommit?: (viewport: TopologyViewport) => void;

  // Compatibility with the old instance-detail caller until it owns Flow state.
  topologyGraph?: Record<string, unknown> | null;
  selectedNodeId?: string | null;
  selectedNode?: TemplateNode | null;
  canOperateInstance?: boolean;
  statusMessage?: string;
  onSelectNode?: (nodeId: string) => void;
  onMoveNode?: (nodeId: string, position: { x: number; y: number }) => void;
};

const emptySelection: TopologySelection = {
  edgeIds: [],
  nodeIds: [],
};

export function RangeInstanceTopologyWorkspace({
  nodes,
  edges,
  regions,
  onRegionsChange,
  viewport = null,
  selection,
  editable, layoutOnly,
  deployedNodeIds = [],
  linkedSwitchIdsByHostId = {},
  platformImageAssets = [],
  cloudProvider,
  openStackFlavors,
  openStackContainerImages,
  instanceTypeAvailability = null,
  runtimeNodeStatus = null,
  onAddNode = () => undefined,
  onConnect = () => undefined,
  onDeleteSelection = () => undefined,
  onLayoutAll = () => undefined,
  onNodeActivate,
  onPositionsCommit,
  onRedo = () => undefined,
  onSelectionChange,
  onUndo = () => undefined,
  onUpdateNode = () => undefined,
  onViewportCommit = () => undefined,
  selectedNodeId = null,
  selectedNode: legacySelectedNode = null,
  canOperateInstance = false,
  onSelectNode,
  onMoveNode,
}: RangeInstanceTopologyWorkspaceProps) {
  const isEditable = editable ?? canOperateInstance;
  const effectiveSelection = selection ?? (
    selectedNodeId
      ? { edgeIds: [], nodeIds: [selectedNodeId] }
      : emptySelection
  );
  const selectedNode = effectiveSelection.regionKey ? null
    : nodes.find((node) => node.id === effectiveSelection.nodeIds[0]) ?? legacySelectedNode;
  const panel = useNodePropertyPanel();
  useEffect(() => {
    if (selectedNode) panel.openOnSelection();
    else panel.setOpen(false);
  }, [selectedNode?.id]);

  function handleSelectionChange(nextSelection: TopologySelection) {
    onSelectionChange?.(nextSelection);
    onSelectNode?.(nextSelection.nodeIds[0] ?? '');
  }

  function handleNodeActivate(nodeId: string) {
    if (nodeId === selectedNode?.id) panel.setOpen(current => !current);
    else panel.openOnSelection();
    onNodeActivate?.(nodeId);
    onSelectNode?.(nodeId);
  }

  function handlePositionsCommit(positions: NodePositionCommit[], nextRegions?: TopologyRegion[]) {
    onPositionsCommit?.(positions, nextRegions);
    positions.forEach(({ id, position }) => onMoveNode?.(id, position));
  }

  return (
    <section className="range-instance-topology-grid" data-testid="range-instance-topology-grid">
      <TopologyFlowCanvas
        edges={edges}
        regions={regions}
        onRegionsChange={onRegionsChange}
        fullscreenTargetSelector=".range-instance-topology-grid"
        mode={isEditable ? layoutOnly ? 'layout' : 'edit' : 'readonly'}
        nodes={nodes}
        onAddNode={onAddNode}
        onConnect={onConnect}
        onDeleteSelection={onDeleteSelection}
        onLayoutAll={onLayoutAll}
        onNodeActivate={handleNodeActivate}
        onPositionsCommit={handlePositionsCommit}
        onRedo={onRedo}
        onSelectionChange={handleSelectionChange}
        onUndo={onUndo}
        onViewportCommit={onViewportCommit}
        selection={effectiveSelection}
        viewport={viewport}
      />

      {selectedNode && panel.mobile && !panel.open && <NodePropertyTrigger label={selectedNode.label} onOpen={() => panel.setOpen(true)} />}
      {selectedNode && panel.open ? <TemplatePropertyPanel
        allNodes={nodes}
        cloudProvider={cloudProvider}
        instanceTypeAvailability={instanceTypeAvailability}
        linkedSwitchIdsByHostId={linkedSwitchIdsByHostId}
        onUpdateNode={onUpdateNode}
        openStackContainerImages={openStackContainerImages}
        openStackFlavors={openStackFlavors}
        platformImageAssets={platformImageAssets}
        readOnly={!isEditable || layoutOnly}
        runtimeNodeStatus={runtimeNodeStatus}
        runtimeExistingNode={Boolean(selectedNode && deployedNodeIds.includes(selectedNode.id))}
        selectedNode={selectedNode}
        onClose={() => panel.setOpen(false)}
      /> : null}
    </section>
  );
}
