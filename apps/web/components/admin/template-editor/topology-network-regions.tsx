'use client';

import React from 'react';
import { Move } from 'lucide-react';
import { ViewportPortal, type XYPosition } from '@xyflow/react';
import {
  MAX_REGION_CONTENT_LENGTH, MAX_REGION_COORDINATE, MAX_REGION_SIZE, MIN_REGION_SIZE,
  type NetworkTopologyRegion, type TopologyRegion, type TopologyRegionAppearance, type TopologyRegionBounds,
} from '@aliyun-cyber-range/scenario-runtime';
import type { TemplateNode } from '../../../lib/scenario-graph';
import { useLatestRef } from '../shared/use-async-helpers';
import type { TemplateEdge } from './template-editor-screen';
import { readNetworkRegions, readTopologyNetworks, topologyNodeSize } from './topology-network-model';

export type CanvasRegion = TopologyRegionAppearance & TopologyRegionBounds & {
  kind: TopologyRegion['kind']; id: string; description: string; content?: string;
  styled: boolean; hasCustomBounds: boolean; minBounds?: TopologyRegionBounds;
  defaultAppearance?: TopologyRegionAppearance; nodeIds: string[];
};

export const regionKey = ({ kind, id }: Pick<TopologyRegion, 'kind' | 'id'>) => `${kind}:${id}`;

const hasBounds = (r: NetworkTopologyRegion | undefined): r is NetworkTopologyRegion & TopologyRegionBounds =>
  Boolean(r && typeof r.x === 'number' && typeof r.y === 'number' && typeof r.width === 'number' && typeof r.height === 'number');

export function buildCanvasRegions(nodes: TemplateNode[], edges: TemplateEdge[], regions: TopologyRegion[]): CanvasRegion[] {
  const styles = new Map(regions.filter((r): r is NetworkTopologyRegion => r.kind === 'network').map(r => [r.id, r]));
  const networks = readTopologyNetworks(nodes, edges);
  return [
    ...readNetworkRegions(nodes, edges).map((region): CanvasRegion => {
      const override = styles.get(region.id);
      const defaultAppearance: TopologyRegionAppearance = { title: region.title, color: region.color.toLowerCase(), borderStyle: 'solid', fill: 'tint' };
      const autoBounds: TopologyRegionBounds = { x: region.x, y: region.y, width: region.width, height: region.height };
      const customBounds = hasBounds(override);
      const effectiveBounds: TopologyRegionBounds = customBounds ? {
        x: Math.min(override.x, autoBounds.x),
        y: Math.min(override.y, autoBounds.y),
        width: Math.max(override.x + override.width, autoBounds.x + autoBounds.width) - Math.min(override.x, autoBounds.x),
        height: Math.max(override.y + override.height, autoBounds.y + autoBounds.height) - Math.min(override.y, autoBounds.y),
      } : autoBounds;
      const appearance = override
        ? { title: override.title, color: override.color, borderStyle: override.borderStyle, fill: override.fill }
        : defaultAppearance;
      const styled = Boolean(override && (
        override.color.toLowerCase() !== defaultAppearance.color
        || override.borderStyle !== defaultAppearance.borderStyle
        || override.fill !== defaultAppearance.fill
      ));
      return { ...region, ...appearance, ...effectiveBounds, kind: 'network', styled, hasCustomBounds: customBounds, minBounds: autoBounds, defaultAppearance };
    }),
    ...regions.flatMap(region => region.kind === 'manual' ? [{
      ...region, description: '说明画布', styled: true, hasCustomBounds: true,
      nodeIds: nodes.filter(node => {
        if (!node.position) return false;
        const size = topologyNodeSize(node, networks.memberships.get(node.id));
        return node.position.x >= region.x && node.position.y >= region.y
          && node.position.x + size.width <= region.x + region.width
          && node.position.y + size.height <= region.y + region.height;
      }).map(node => node.id),
    }] : []),
  ];
}

type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const RESIZE_HANDLES: ReadonlyArray<{ dir: ResizeHandle; label: string }> = [
  { dir: 'n', label: '从上边调整区域大小' }, { dir: 'e', label: '从右边调整区域大小' },
  { dir: 's', label: '从下边调整区域大小' }, { dir: 'w', label: '从左边调整区域大小' },
  { dir: 'nw', label: '从左上角调整区域大小' }, { dir: 'ne', label: '从右上角调整区域大小' },
  { dir: 'sw', label: '从左下角调整区域大小' }, { dir: 'se', label: '拖动调整区域大小' },
];

type RegionDrag = {
  pointerId: number; region: CanvasRegion; origin: XYPosition; startClient: XYPosition;
  activated: boolean; resize: ResizeHandle | null; target: HTMLButtonElement;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const DRAG_THRESHOLD_PX = 3;

function InlineRegionEditor({ initialValue, onCommit, onClose }: { initialValue: string; onCommit: (nextValue: string) => void; onClose: () => void }) {
  const [draft, setDraft] = React.useState(initialValue);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const committedRef = React.useRef(false);

  React.useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  function finish(nextValue: string) {
    if (committedRef.current) return;
    committedRef.current = true;
    const normalized = nextValue.replace(/\r\n?/g, '\n').slice(0, MAX_REGION_CONTENT_LENGTH);
    if (normalized !== initialValue) onCommit(normalized);
    onClose();
  }

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <textarea ref={textareaRef} className="topology-region-editor nodrag nopan nowheel" aria-label="说明画布正文"
      placeholder="输入靶场背景、网段用途或攻防路线说明…" maxLength={MAX_REGION_CONTENT_LENGTH} value={draft}
      onChange={e => setDraft(e.target.value)} onPointerDown={stop} onMouseDown={stop} onClick={stop} onDoubleClick={stop}
      onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); finish(draft); } }}
      onBlur={() => finish(draft)} />
  );
}

interface TopologyNetworkRegionsProps {
  regions: CanvasRegion[]; selectedKey: string | null; editingKey?: string | null; canEdit: boolean;
  toFlow: (position: XYPosition) => XYPosition; onSelect: (region: CanvasRegion) => void;
  onStartEdit?: (key: string) => void; onFinishEdit?: () => void;
  onContentChange?: (region: CanvasRegion, content: string) => void;
  onBoundsChange: (region: CanvasRegion, bounds: TopologyRegionBounds) => void;
  onMoveStart: (region: CanvasRegion) => void; onMovePreview: (delta: XYPosition) => void;
  onMoveEnd: (region: CanvasRegion, bounds: TopologyRegionBounds | null) => void;
}

export function TopologyNetworkRegions({
  regions, selectedKey, editingKey = null, canEdit, toFlow, onSelect, onStartEdit, onFinishEdit,
  onContentChange, onBoundsChange, onMoveStart, onMovePreview, onMoveEnd,
}: TopologyNetworkRegionsProps) {
  const drag = React.useRef<RegionDrag | null>(null);
  const frame = React.useRef<number | null>(null);
  const callbacks = useLatestRef({ onMoveEnd, onMovePreview });
  const [preview, setPreview] = React.useState<{ key: string; bounds: TopologyRegionBounds } | null>(null);

  const clearFrame = () => { if (frame.current !== null) cancelAnimationFrame(frame.current); frame.current = null; };

  const cancel = React.useCallback(() => {
    const gesture = drag.current;
    drag.current = null;
    clearFrame();
    setPreview(null);
    if (!gesture) return;
    if (!gesture.resize) callbacks.current.onMoveEnd(gesture.region, null);
    if (gesture.target.hasPointerCapture?.(gesture.pointerId)) gesture.target.releasePointerCapture(gesture.pointerId);
  }, [callbacks]);

  React.useEffect(() => { if (!canEdit) cancel(); }, [canEdit, cancel]);

  React.useEffect(() => {
    const keyDown = (e: KeyboardEvent) => { if (e.key === 'Escape' && drag.current) { e.preventDefault(); e.stopPropagation(); cancel(); } };
    const visibilityChange = () => { if (document.hidden) cancel(); };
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

  function start(event: React.PointerEvent<HTMLButtonElement>, region: CanvasRegion, resize: ResizeHandle | null) {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (!canEdit) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(region);
    drag.current = {
      pointerId: event.pointerId, region, origin: toFlow({ x: event.clientX, y: event.clientY }),
      startClient: { x: event.clientX, y: event.clientY }, activated: false, resize, target: event.currentTarget,
    };
    if (!resize) onMoveStart(region);
  }

  function readBounds(event: React.PointerEvent, gesture: RegionDrag): TopologyRegionBounds {
    const { region, origin, resize } = gesture;
    const point = toFlow({ x: event.clientX, y: event.clientY });
    const dx = Math.round(point.x - origin.x);
    const dy = Math.round(point.y - origin.y);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return region;
    if (!resize) {
      return {
        x: clamp(region.x + dx, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE),
        y: clamp(region.y + dy, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE),
        width: region.width, height: region.height,
      };
    }
    const beforeRight = region.x + region.width;
    const beforeBottom = region.y + region.height;
    const networkMin = region.kind === 'network' ? region.minBounds : undefined;
    const minW = Math.min(140, Math.max(MIN_REGION_SIZE, region.width));
    const minH = Math.min(96, Math.max(MIN_REGION_SIZE, region.height));

    const nextLeft = resize.includes('w')
      ? clamp(region.x + dx, Math.max(-MAX_REGION_COORDINATE, beforeRight - MAX_REGION_SIZE), networkMin ? networkMin.x : beforeRight - minW)
      : region.x;
    const nextRight = resize.includes('e')
      ? clamp(beforeRight + dx, networkMin ? networkMin.x + networkMin.width : nextLeft + minW, Math.min(MAX_REGION_COORDINATE, nextLeft + MAX_REGION_SIZE))
      : beforeRight;
    const nextTop = resize.includes('n')
      ? clamp(region.y + dy, Math.max(-MAX_REGION_COORDINATE, beforeBottom - MAX_REGION_SIZE), networkMin ? networkMin.y : beforeBottom - minH)
      : region.y;
    const nextBottom = resize.includes('s')
      ? clamp(beforeBottom + dy, networkMin ? networkMin.y + networkMin.height : nextTop + minH, Math.min(MAX_REGION_COORDINATE, nextTop + MAX_REGION_SIZE))
      : beforeBottom;

    return {
      x: nextLeft, y: nextTop,
      width: clamp(nextRight - nextLeft, MIN_REGION_SIZE, MAX_REGION_SIZE),
      height: clamp(nextBottom - nextTop, MIN_REGION_SIZE, MAX_REGION_SIZE),
    };
  }

  function move(event: React.PointerEvent) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!gesture.activated) {
      if (Math.hypot(event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y) < DRAG_THRESHOLD_PX) return;
      gesture.activated = true;
    }
    const bounds = readBounds(event, gesture);
    clearFrame();
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setPreview({ key: regionKey(gesture.region), bounds });
      if (!gesture.resize) callbacks.current.onMovePreview({ x: bounds.x - gesture.region.x, y: bounds.y - gesture.region.y });
    });
  }

  function finish(event: React.PointerEvent, cancelGesture = false) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    drag.current = null;
    clearFrame();
    setPreview(null);
    const before = gesture.region;
    const movedEnough = gesture.activated || Math.hypot(event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y) >= DRAG_THRESHOLD_PX;
    const bounds = movedEnough ? readBounds(event, gesture) : before;
    const changed = movedEnough && (bounds.x !== before.x || bounds.y !== before.y || bounds.width !== before.width || bounds.height !== before.height);
    if (gesture.resize) {
      if (!cancelGesture && canEdit && changed) onBoundsChange(before, bounds);
    } else {
      onMoveEnd(before, !cancelGesture && canEdit && changed ? bounds : null);
    }
    if (gesture.target.hasPointerCapture?.(gesture.pointerId)) gesture.target.releasePointerCapture(gesture.pointerId);
  }

  return (
    <ViewportPortal>
      <div className="topology-network-regions" aria-label="画布区域">
        {regions.map(region => {
          const key = regionKey(region);
          const selected = selectedKey === key;
          const isEditing = editingKey === key && canEdit && region.kind === 'manual';
          const bounds = preview?.key === key ? preview.bounds : region;
          const style = {
            left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height,
            '--topology-region-color': region.color,
            ...(region.styled ? { borderColor: region.color, borderStyle: region.borderStyle } : {}),
          } as React.CSSProperties;
          return (
            <section key={key} className="topology-network-region" data-region-id={region.id}
              data-region-kind={region.kind} data-region-styled={region.styled} data-region-fill={region.fill}
              data-selected={selected} data-editing={isEditing ? 'true' : 'false'}
              aria-label={`${region.title}，${region.description}`} style={style}>
              <header>
                <button type="button" className="topology-region-title nodrag nopan" aria-pressed={selected}
                  aria-label={`${region.title}，查看区域属性`} data-movable={canEdit}
                  title={canEdit ? '点击选择区域，拖动标题移动区域及区内节点' : '查看区域属性'}
                  onClick={e => { e.stopPropagation(); onSelect(region); }}
                  onPointerDown={e => start(e, region, null)} onPointerMove={move}
                  onPointerUp={e => finish(e)} onPointerCancel={e => finish(e, true)} onLostPointerCapture={cancel}>
                  <i aria-hidden="true" style={{ backgroundColor: region.color }} />
                  <strong title={region.title}>{region.title}</strong><span>{region.description}</span>
                  {canEdit && <Move className="topology-region-move-icon" aria-hidden="true" />}
                </button>
              </header>
              {region.kind === 'manual' && (
                <div className={`topology-region-body${isEditing ? ' is-editing nodrag nopan nowheel' : ''}`}
                  data-testid={`topology-region-body-${region.id}`}
                  onClick={e => { e.stopPropagation(); if (!isEditing) onSelect(region); }}
                  onDoubleClick={e => { if (!canEdit) return; e.stopPropagation(); onSelect(region); onStartEdit?.(key); }}>
                  {isEditing ? (
                    <InlineRegionEditor initialValue={region.content ?? ''} onCommit={next => onContentChange?.(region, next)} onClose={() => onFinishEdit?.()} />
                  ) : region.content ? (
                    <div className="topology-region-content">{region.content}</div>
                  ) : canEdit ? (
                    <span className="topology-region-placeholder">双击输入说明内容…</span>
                  ) : null}
                </div>
              )}
              {selected && canEdit && RESIZE_HANDLES.map(({ dir, label }) => (
                <button key={dir} type="button" className={`topology-region-resize topology-region-resize-${dir} nodrag nopan`}
                  data-resize-handle={dir} aria-label={label} title={label} tabIndex={-1}
                  onPointerDown={e => start(e, region, dir)} onPointerMove={move}
                  onPointerUp={e => finish(e)} onPointerCancel={e => finish(e, true)} onLostPointerCapture={cancel} />
              ))}
            </section>
          );
        })}
      </div>
    </ViewportPortal>
  );
}
