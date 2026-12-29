import { MAX_TOPOLOGY_REGIONS, readTopologyRegions, type TopologyRegion } from '@aliyun-cyber-range/scenario-runtime';
import { getViewportForBounds, type Rect, type XYPosition } from '@xyflow/react';
import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TopologyLayoutSize } from './topology-flow-layout';
import type { TopologyResourceKind } from './topology-flow-resource-rail';
import type { TopologyFlowNode as TopologyFlowNodeState, TopologySelection, TopologyViewport } from './topology-flow-types';
import { regionKey, type CanvasRegion } from './topology-network-regions';
import type { RegionPatch } from './topology-region-properties';

export const TOPOLOGY_FIT_VIEW_OPTIONS = { maxZoom: 1.2, padding: 0.2 } as const;
const RESOURCE_NODE_FOOTPRINT = { height: 96, width: 208 };
const RESOURCE_PLACEMENT_STEP = { x: 240, y: 144 };

export function isTopologyResourceKind(value: string): value is TopologyResourceKind {
  return value === 'router' || value === 'switch' || value === 'ecs' || value === 'container';
}

export function isEditableKeyboardTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

export function hasSameViewport(left: TopologyViewport | null, right: TopologyViewport | null) {
  return left === right || (left?.x === right?.x && left?.y === right?.y && left?.zoom === right?.zoom);
}

export function applyNodeSelection(nodes: TopologyFlowNodeState[], selection: TopologySelection) {
  const selectedNodeIds = new Set(selection.nodeIds);
  return nodes.map((node) => ({ ...node, selected: selectedNodeIds.has(node.id) }));
}

function overlaps(a: XYPosition, b: XYPosition) {
  return a.x < b.x + RESOURCE_NODE_FOOTPRINT.width
    && a.x + RESOURCE_NODE_FOOTPRINT.width > b.x
    && a.y < b.y + RESOURCE_NODE_FOOTPRINT.height
    && a.y + RESOURCE_NODE_FOOTPRINT.height > b.y;
}

export function findResourceInsertionPosition(nodes: TemplateNode[], preferredPosition: XYPosition) {
  const existing = nodes.flatMap((node) => (node.position ? [node.position] : []));
  for (let ring = 0; ring <= existing.length + 1; ring += 1) {
    const cardinal = ring === 0
      ? [{ column: 0, row: 0 }]
      : [{ column: ring, row: 0 }, { column: 0, row: ring }, { column: -ring, row: 0 }, { column: 0, row: -ring }];
    for (const { column, row } of cardinal) {
      const candidate = { x: preferredPosition.x + column * RESOURCE_PLACEMENT_STEP.x, y: preferredPosition.y + row * RESOURCE_PLACEMENT_STEP.y };
      if (!existing.some((pos) => overlaps(candidate, pos))) return candidate;
    }
    for (let row = -ring; row <= ring; row += 1) {
      for (let column = -ring; column <= ring; column += 1) {
        if (ring === 0 || (Math.abs(row) !== ring && Math.abs(column) !== ring) || row === 0 || column === 0) continue;
        const candidate = { x: preferredPosition.x + column * RESOURCE_PLACEMENT_STEP.x, y: preferredPosition.y + row * RESOURCE_PLACEMENT_STEP.y };
        if (!existing.some((pos) => overlaps(candidate, pos))) return candidate;
      }
    }
  }
  return preferredPosition;
}

export function syncFlowNodesFromExternal(
  currentNodes: TopologyFlowNodeState[],
  externalFlowNodes: TopologyFlowNodeState[],
  flags: { topology: boolean; connectMode: boolean; edges: boolean },
) {
  const currentById = new Map(currentNodes.map((node) => [node.id, node]));
  let hasChanges = currentNodes.length !== externalFlowNodes.length;
  const nextNodes = externalFlowNodes.map((ext) => {
    const cur = currentById.get(ext.id);
    if (!cur) { hasChanges = true; return ext; }
    const syncPos = flags.topology && (cur.position.x !== ext.position.x || cur.position.y !== ext.position.y);
    const syncData = (flags.topology || flags.connectMode || flags.edges) && (
      cur.type !== ext.type || cur.data.topologyNode !== ext.data.topologyNode || cur.data.connectMode !== ext.data.connectMode
      || cur.data.sourcePorts !== ext.data.sourcePorts || cur.data.targetPorts !== ext.data.targetPorts
    );
    const syncSel = cur.selected !== ext.selected;
    const syncSize = cur.style?.width !== ext.style?.width || cur.style?.height !== ext.style?.height;
    if (!syncPos && !syncData && !syncSel && !syncSize) return cur;
    hasChanges = true;
    return {
      ...cur,
      ...(syncData ? { data: ext.data, type: ext.type } : {}),
      ...(syncPos ? { position: ext.position } : {}),
      ...(syncSel ? { selected: ext.selected } : {}),
      ...(syncSize ? { style: ext.style } : {}),
    };
  });
  return hasChanges ? nextNodes : currentNodes;
}

export function computeInitialFitViewport(
  nodeBounds: Rect,
  canvasRegions: CanvasRegion[],
  canvasWidth: number,
  canvasHeight: number,
  viewport: TopologyViewport | null,
): TopologyViewport | null {
  let minX = nodeBounds.x, minY = nodeBounds.y;
  let maxX = nodeBounds.x + nodeBounds.width, maxY = nodeBounds.y + nodeBounds.height;
  for (const region of canvasRegions) {
    minX = Math.min(minX, region.x); minY = Math.min(minY, region.y);
    maxX = Math.max(maxX, region.x + region.width); maxY = Math.max(maxY, region.y + region.height);
  }
  const combined = { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  const needsFit = !viewport
    || combined.x * viewport.zoom + viewport.x < 4
    || (combined.x + combined.width) * viewport.zoom + viewport.x > canvasWidth - 4
    || combined.y * viewport.zoom + viewport.y < 4
    || (combined.y + combined.height) * viewport.zoom + viewport.y > canvasHeight - 4;
  if (!needsFit) return null;
  return getViewportForBounds(combined, canvasWidth, canvasHeight, 0.1, TOPOLOGY_FIT_VIEW_OPTIONS.maxZoom, TOPOLOGY_FIT_VIEW_OPTIONS.padding);
}

export function computeResizeAdjustedViewport(
  canvas: HTMLElement,
  toolbar: HTMLElement,
  previousSize: TopologyLayoutSize | null,
  currentSize: TopologyLayoutSize,
  node: TopologyFlowNodeState,
  allBounds: Rect,
  transform: [number, number, number],
): TopologyViewport | null {
  const [offsetX, offsetY, zoom] = transform;
  const current = { x: offsetX, y: offsetY, zoom };
  let target = current;
  if (previousSize && (previousSize.width !== currentSize.width || previousSize.height !== currentSize.height)) {
    const fit = (size: TopologyLayoutSize) => getViewportForBounds(allBounds, size.width, size.height, 0.1, TOPOLOGY_FIT_VIEW_OPTIONS.maxZoom, TOPOLOGY_FIT_VIEW_OPTIONS.padding);
    const prevFit = fit(previousSize);
    const fitted = Math.abs(prevFit.zoom - zoom) < 0.001 && Math.abs(prevFit.x - offsetX) < 1 && Math.abs(prevFit.y - offsetY) < 1;
    target = fitted ? fit(currentSize) : { x: offsetX + (currentSize.width - previousSize.width) / 2, y: offsetY + (currentSize.height - previousSize.height) / 2, zoom };
  }
  const controls = canvas.querySelector<HTMLElement>('.react-flow__controls');
  const top = Math.max(8, toolbar.offsetTop + toolbar.offsetHeight - canvas.offsetTop + 8);
  const left = controls && controls.offsetWidth < controls.offsetHeight ? controls.offsetLeft + controls.offsetWidth + 8 : 8;
  const bottom = controls && controls.offsetWidth >= controls.offsetHeight ? controls.offsetTop - 8 : canvas.clientHeight - 24;
  const width = canvas.clientWidth - left - 8, height = bottom - top;
  const nodeWidth = Number(node.style?.width), nodeHeight = Number(node.style?.height);
  if (!nodeWidth || !nodeHeight || width <= 0 || height <= 0) return null;
  const nextZoom = Math.max(0.1, Math.min(target.zoom, width / nodeWidth, height / nodeHeight));
  const next = {
    x: Math.max(left - node.position.x * nextZoom, Math.min(target.x, left + width - (node.position.x + nodeWidth) * nextZoom)),
    y: Math.max(top - node.position.y * nextZoom, Math.min(target.y, bottom - (node.position.y + nodeHeight) * nextZoom)),
    zoom: nextZoom,
  };
  return hasSameViewport(next, current) ? null : next;
}

export function buildUpdatedRegions(regions: TopologyRegion[], region: CanvasRegion, patch: RegionPatch): TopologyRegion[] | null {
  const key = regionKey(region);
  const index = regions.findIndex((item) => regionKey(item) === key);
  const existing = index >= 0 ? regions[index] : undefined;
  const patchingBounds = 'x' in patch || 'y' in patch || 'width' in patch || 'height' in patch;
  const baseCandidate = region.kind === 'network'
    ? {
        kind: 'network' as const, id: region.id, title: region.title, color: region.color, borderStyle: region.borderStyle, fill: region.fill,
        ...(region.hasCustomBounds || patchingBounds ? { x: region.x, y: region.y, width: region.width, height: region.height } : {}),
        ...patch,
      }
    : {
        kind: 'manual' as const, id: region.id, title: region.title, color: region.color, borderStyle: region.borderStyle, fill: region.fill,
        x: region.x, y: region.y, width: region.width, height: region.height,
        ...(region.content !== undefined ? { content: region.content } : {}),
        ...patch,
      };
  const [next] = readTopologyRegions([baseCandidate]);
  if (!next || (existing && JSON.stringify(existing) === JSON.stringify(next))) return null;
  if (!existing && next.kind === 'network' && region.defaultAppearance) {
    const sameApp = next.title === region.defaultAppearance.title && next.color === region.defaultAppearance.color
      && next.borderStyle === region.defaultAppearance.borderStyle && next.fill === region.defaultAppearance.fill;
    const sameBounds = next.x === undefined || (region.minBounds && next.x === region.minBounds.x && next.y === region.minBounds.y && next.width === region.minBounds.width && next.height === region.minBounds.height);
    if (sameApp && sameBounds) return null;
  }
  if (index < 0 && regions.length >= MAX_TOPOLOGY_REGIONS) return null;
  return index < 0 ? [...regions, next] : regions.map((item, i) => (i === index ? next : item));
}
