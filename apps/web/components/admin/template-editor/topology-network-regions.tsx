'use client';

import React from 'react';
import { Move } from 'lucide-react';
import { ViewportPortal, type XYPosition } from '@xyflow/react';
import {
  MAX_REGION_COORDINATE, MAX_REGION_SIZE, MIN_REGION_SIZE,
  type TopologyRegion, type TopologyRegionAppearance, type TopologyRegionBounds,
} from '@aliyun-cyber-range/scenario-runtime';

import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TemplateEdge } from './template-editor-screen';
import { readNetworkRegions, readTopologyNetworks, topologyNodeSize } from './topology-network-model';

export type CanvasRegion = TopologyRegionAppearance & TopologyRegionBounds & {
  kind: TopologyRegion['kind'];
  id: string;
  description: string;
  styled: boolean;
  nodeIds: string[];
};

export const regionKey = ({ kind, id }: Pick<TopologyRegion, 'kind' | 'id'>) => kind + ':' + id;

export function buildCanvasRegions(nodes: TemplateNode[], edges: TemplateEdge[], regions: TopologyRegion[]): CanvasRegion[] {
  const styles = new Map(regions.filter(region => region.kind === 'network').map(region => [region.id, region]));
  const networks = readTopologyNetworks(nodes, edges);
  return [
    ...regions.flatMap(region => region.kind === 'manual' ? [{
      ...region, description: '画布标注', styled: true,
      nodeIds: nodes.filter(node => {
        if (!node.position) return false;
        const size = topologyNodeSize(node, networks.memberships.get(node.id));
        return node.position.x >= region.x && node.position.y >= region.y
          && node.position.x + size.width <= region.x + region.width
          && node.position.y + size.height <= region.y + region.height;
      }).map(node => node.id),
    }] : []),
    ...readNetworkRegions(nodes, edges).map((region): CanvasRegion => ({
      ...region, kind: 'network', borderStyle: 'solid', fill: 'tint', ...styles.get(region.id), styled: styles.has(region.id),
    })),
  ];
}

type RegionDrag = {
  pointerId: number;
  region: CanvasRegion;
  origin: XYPosition;
  resize: boolean;
  target: HTMLButtonElement;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function TopologyNetworkRegions({
  regions, selectedKey, canEdit, toFlow, onSelect, onBoundsChange, onMoveStart, onMovePreview, onMoveEnd,
}: {
  regions: CanvasRegion[];
  selectedKey: string | null;
  canEdit: boolean;
  toFlow: (position: XYPosition) => XYPosition;
  onSelect: (region: CanvasRegion) => void;
  onBoundsChange: (region: CanvasRegion, bounds: TopologyRegionBounds) => void;
  onMoveStart: (region: CanvasRegion) => void;
  onMovePreview: (delta: XYPosition) => void;
  onMoveEnd: (region: CanvasRegion, bounds: TopologyRegionBounds | null) => void;
}) {
  const drag = React.useRef<RegionDrag | null>(null);
  const frame = React.useRef<number | null>(null);
  const callbacks = React.useRef({ onMoveEnd, onMovePreview });
  callbacks.current = { onMoveEnd, onMovePreview };
  const [preview, setPreview] = React.useState<{ key: string; bounds: TopologyRegionBounds } | null>(null);

  function clearFrame() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }

  const cancel = React.useCallback(() => {
    const gesture = drag.current;
    drag.current = null;
    clearFrame();
    setPreview(null);
    if (!gesture) return;
    if (!gesture.resize) callbacks.current.onMoveEnd(gesture.region, null);
    if (gesture.target.hasPointerCapture?.(gesture.pointerId)) gesture.target.releasePointerCapture(gesture.pointerId);
  }, []);

  React.useEffect(() => {
    if (!canEdit) cancel();
  }, [canEdit, cancel]);

  React.useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
    function visibilityChange() {
      if (document.hidden) cancel();
    }
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', keyDown, true);
    document.addEventListener('visibilitychange', visibilityChange);
    return () => {
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', keyDown, true);
      document.removeEventListener('visibilitychange', visibilityChange);
      cancel();
    };
  }, [cancel]);

  function start(event: React.PointerEvent<HTMLButtonElement>, region: CanvasRegion, resize: boolean) {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (!canEdit) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(region);
    drag.current = {
      pointerId: event.pointerId, region, origin: toFlow({ x: event.clientX, y: event.clientY }), resize,
      target: event.currentTarget,
    };
    if (!resize) onMoveStart(region);
  }

  function readBounds(event: React.PointerEvent, gesture: RegionDrag): TopologyRegionBounds {
    const { region, origin, resize } = gesture;
    const point = toFlow({ x: event.clientX, y: event.clientY });
    const dx = Math.round(point.x - origin.x), dy = Math.round(point.y - origin.y);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return region;
    return resize ? {
      x: region.x, y: region.y,
      width: clamp(region.width + dx, MIN_REGION_SIZE, MAX_REGION_SIZE),
      height: clamp(region.height + dy, MIN_REGION_SIZE, MAX_REGION_SIZE),
    } : {
      x: clamp(region.x + dx, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE),
      y: clamp(region.y + dy, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE),
      width: region.width, height: region.height,
    };
  }

  function move(event: React.PointerEvent) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const bounds = readBounds(event, gesture);
    clearFrame();
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setPreview({ key: regionKey(gesture.region), bounds });
      if (!gesture.resize) callbacks.current.onMovePreview({ x: bounds.x - gesture.region.x, y: bounds.y - gesture.region.y });
    });
  }

  function finish(event: React.PointerEvent, cancel = false) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    drag.current = null;
    clearFrame();
    setPreview(null);
    const before = gesture.region;
    const bounds = readBounds(event, gesture);
    const changed = bounds.x !== before.x || bounds.y !== before.y || bounds.width !== before.width || bounds.height !== before.height;
    if (gesture.resize) {
      if (!cancel && canEdit && changed) onBoundsChange(before, bounds);
    } else {
      onMoveEnd(before, !cancel && canEdit && changed ? bounds : null);
    }
    if (gesture.target.hasPointerCapture?.(gesture.pointerId)) gesture.target.releasePointerCapture(gesture.pointerId);
  }

  return (
    <ViewportPortal>
      <div className="topology-network-regions" aria-label="画布区域">
        {regions.map(region => {
          const key = regionKey(region);
          const selected = selectedKey === key;
          const bounds = preview?.key === key ? preview.bounds : region;
          const style = {
            left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height,
            '--topology-region-color': region.color,
            ...(region.styled ? { borderColor: region.color, borderStyle: region.borderStyle } : {}),
          } as React.CSSProperties;
          return (
            <section key={key} className="topology-network-region" data-region-id={region.id}
              data-region-kind={region.kind} data-region-styled={region.styled} data-region-fill={region.fill}
              data-selected={selected} aria-label={region.title + '，' + region.description} style={style}>
              <header>
                <button type="button" className="topology-region-title nodrag nopan" aria-pressed={selected}
                  aria-label={region.title + '，查看区域属性'} data-movable={canEdit}
                  title={canEdit ? '点击选择区域，拖动标题移动区域及区内节点' : '查看区域属性'}
                  onClick={(event) => { event.stopPropagation(); onSelect(region); }}
                  onPointerDown={(event) => start(event, region, false)} onPointerMove={move}
                  onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
                  onLostPointerCapture={cancel}>
                  <i aria-hidden="true" style={{ backgroundColor: region.color }} />
                  <strong title={region.title}>{region.title}</strong><span>{region.description}</span>
                  {canEdit && <Move className="topology-region-move-icon" aria-hidden="true" />}
                </button>
              </header>
              {selected && canEdit && region.kind === 'manual' && (
                <button type="button" className="topology-region-resize nodrag nopan"
                  aria-label="拖动调整区域大小" title="拖动调整区域大小" tabIndex={-1}
                  onPointerDown={(event) => start(event, region, true)} onPointerMove={move}
                  onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
                  onLostPointerCapture={cancel} />
              )}
            </section>
          );
        })}
      </div>
    </ViewportPortal>
  );
}
