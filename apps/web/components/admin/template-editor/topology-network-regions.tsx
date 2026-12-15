'use client';

import React from 'react';
import { Move } from 'lucide-react';
import { ViewportPortal, type XYPosition } from '@xyflow/react';
import {
  MAX_REGION_CONTENT_LENGTH, MAX_REGION_COORDINATE, MAX_REGION_SIZE, MIN_REGION_SIZE,
  type NetworkTopologyRegion, type TopologyRegion, type TopologyRegionAppearance, type TopologyRegionBounds,
} from '@aliyun-cyber-range/scenario-runtime';

import type { TemplateNode } from '../../../lib/scenario-graph';
import type { TemplateEdge } from './template-editor-screen';
import { readNetworkRegions, readTopologyNetworks, topologyNodeSize } from './topology-network-model';

export type CanvasRegion = TopologyRegionAppearance & TopologyRegionBounds & {
  kind: TopologyRegion['kind'];
  id: string;
  description: string;
  content?: string;
  styled: boolean;
  hasCustomBounds: boolean;
  minBounds?: TopologyRegionBounds;
  defaultAppearance?: TopologyRegionAppearance;
  nodeIds: string[];
};

export const regionKey = ({ kind, id }: Pick<TopologyRegion, 'kind' | 'id'>) => kind + ':' + id;

function hasBounds(region: NetworkTopologyRegion | undefined): region is NetworkTopologyRegion & TopologyRegionBounds {
  return Boolean(
    region
    && typeof region.x === 'number'
    && typeof region.y === 'number'
    && typeof region.width === 'number'
    && typeof region.height === 'number',
  );
}

export function buildCanvasRegions(nodes: TemplateNode[], edges: TemplateEdge[], regions: TopologyRegion[]): CanvasRegion[] {
  const styles = new Map(
    regions
      .filter((region): region is NetworkTopologyRegion => region.kind === 'network')
      .map(region => [region.id, region]),
  );
  const networks = readTopologyNetworks(nodes, edges);
  return [
    ...readNetworkRegions(nodes, edges).map((region): CanvasRegion => {
      const override = styles.get(region.id);
      const defaultAppearance: TopologyRegionAppearance = {
        title: region.title,
        color: region.color.toLowerCase(),
        borderStyle: 'solid',
        fill: 'tint',
      };
      const autoBounds: TopologyRegionBounds = {
        x: region.x,
        y: region.y,
        width: region.width,
        height: region.height,
      };
      const customBounds = hasBounds(override);
      const effectiveBounds: TopologyRegionBounds = customBounds
        ? (() => {
            const left = Math.min(override.x, autoBounds.x);
            const top = Math.min(override.y, autoBounds.y);
            const right = Math.max(override.x + override.width, autoBounds.x + autoBounds.width);
            const bottom = Math.max(override.y + override.height, autoBounds.y + autoBounds.height);
            return { x: left, y: top, width: right - left, height: bottom - top };
          })()
        : autoBounds;
      const appearance = override
        ? {
            title: override.title,
            color: override.color,
            borderStyle: override.borderStyle,
            fill: override.fill,
          }
        : defaultAppearance;
      const styled = Boolean(
        override && (
          override.color.toLowerCase() !== defaultAppearance.color
          || override.borderStyle !== defaultAppearance.borderStyle
          || override.fill !== defaultAppearance.fill
        ),
      );
      return {
        ...region,
        ...appearance,
        ...effectiveBounds,
        kind: 'network',
        styled,
        hasCustomBounds: customBounds,
        minBounds: autoBounds,
        defaultAppearance,
      };
    }),
    ...regions.flatMap(region => region.kind === 'manual' ? [{
      ...region,
      description: '说明画布',
      styled: true,
      hasCustomBounds: true,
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
  { dir: 'n', label: '从上边调整区域大小' },
  { dir: 'e', label: '从右边调整区域大小' },
  { dir: 's', label: '从下边调整区域大小' },
  { dir: 'w', label: '从左边调整区域大小' },
  { dir: 'nw', label: '从左上角调整区域大小' },
  { dir: 'ne', label: '从右上角调整区域大小' },
  { dir: 'sw', label: '从左下角调整区域大小' },
  { dir: 'se', label: '拖动调整区域大小' },
];

type RegionDrag = {
  pointerId: number;
  region: CanvasRegion;
  origin: XYPosition;
  startClient: XYPosition;
  activated: boolean;
  resize: ResizeHandle | null;
  target: HTMLButtonElement;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const DRAG_THRESHOLD_PX = 3;

function InlineRegionEditor({
  initialValue,
  onCommit,
  onClose,
}: {
  initialValue: string;
  onCommit: (nextValue: string) => void;
  onClose: () => void;
}) {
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
    if (normalized !== initialValue) {
      onCommit(normalized);
    }
    onClose();
  }

  return (
    <textarea
      ref={textareaRef}
      className="topology-region-editor nodrag nopan nowheel"
      aria-label="说明画布正文"
      placeholder="输入靶场背景、网段用途或攻防路线说明…"
      maxLength={MAX_REGION_CONTENT_LENGTH}
      value={draft}
      onChange={event => setDraft(event.target.value)}
      onPointerDown={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(draft);
        }
      }}
      onBlur={() => finish(draft)}
    />
  );
}

export function TopologyNetworkRegions({
  regions,
  selectedKey,
  editingKey = null,
  canEdit,
  toFlow,
  onSelect,
  onStartEdit,
  onFinishEdit,
  onContentChange,
  onBoundsChange,
  onMoveStart,
  onMovePreview,
  onMoveEnd,
}: {
  regions: CanvasRegion[];
  selectedKey: string | null;
  editingKey?: string | null;
  canEdit: boolean;
  toFlow: (position: XYPosition) => XYPosition;
  onSelect: (region: CanvasRegion) => void;
  onStartEdit?: (key: string) => void;
  onFinishEdit?: () => void;
  onContentChange?: (region: CanvasRegion, content: string) => void;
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

  function start(event: React.PointerEvent<HTMLButtonElement>, region: CanvasRegion, resize: ResizeHandle | null) {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (!canEdit) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(region);
    drag.current = {
      pointerId: event.pointerId,
      region,
      origin: toFlow({ x: event.clientX, y: event.clientY }),
      startClient: { x: event.clientX, y: event.clientY },
      activated: false,
      resize,
      target: event.currentTarget,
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
        width: region.width,
        height: region.height,
      };
    }

    const beforeLeft = region.x;
    const beforeTop = region.y;
    const beforeRight = region.x + region.width;
    const beforeBottom = region.y + region.height;

    let nextLeft = beforeLeft;
    let nextTop = beforeTop;
    let nextRight = beforeRight;
    let nextBottom = beforeBottom;

    if (region.kind === 'network' && region.minBounds) {
      const minLeft = region.minBounds.x;
      const minTop = region.minBounds.y;
      const minRight = region.minBounds.x + region.minBounds.width;
      const minBottom = region.minBounds.y + region.minBounds.height;

      if (resize.includes('w')) {
        nextLeft = clamp(beforeLeft + dx, Math.max(-MAX_REGION_COORDINATE, beforeRight - MAX_REGION_SIZE), minLeft);
      }
      if (resize.includes('e')) {
        nextRight = clamp(beforeRight + dx, minRight, Math.min(MAX_REGION_COORDINATE, nextLeft + MAX_REGION_SIZE));
      }
      if (resize.includes('n')) {
        nextTop = clamp(beforeTop + dy, Math.max(-MAX_REGION_COORDINATE, beforeBottom - MAX_REGION_SIZE), minTop);
      }
      if (resize.includes('s')) {
        nextBottom = clamp(beforeBottom + dy, minBottom, Math.min(MAX_REGION_COORDINATE, nextTop + MAX_REGION_SIZE));
      }
    } else {
      const minWidth = Math.min(140, Math.max(MIN_REGION_SIZE, region.width));
      const minHeight = Math.min(96, Math.max(MIN_REGION_SIZE, region.height));

      if (resize.includes('w')) {
        nextLeft = clamp(beforeLeft + dx, Math.max(-MAX_REGION_COORDINATE, beforeRight - MAX_REGION_SIZE), beforeRight - minWidth);
      }
      if (resize.includes('e')) {
        nextRight = clamp(beforeRight + dx, nextLeft + minWidth, Math.min(MAX_REGION_COORDINATE, nextLeft + MAX_REGION_SIZE));
      }
      if (resize.includes('n')) {
        nextTop = clamp(beforeTop + dy, Math.max(-MAX_REGION_COORDINATE, beforeBottom - MAX_REGION_SIZE), beforeBottom - minHeight);
      }
      if (resize.includes('s')) {
        nextBottom = clamp(beforeBottom + dy, nextTop + minHeight, Math.min(MAX_REGION_COORDINATE, nextTop + MAX_REGION_SIZE));
      }
    }

    return {
      x: nextLeft,
      y: nextTop,
      width: clamp(nextRight - nextLeft, MIN_REGION_SIZE, MAX_REGION_SIZE),
      height: clamp(nextBottom - nextTop, MIN_REGION_SIZE, MAX_REGION_SIZE),
    };
  }

  function move(event: React.PointerEvent) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!gesture.activated) {
      const dist = Math.hypot(event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y);
      if (dist < DRAG_THRESHOLD_PX) return;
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
    const dist = Math.hypot(event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y);
    const movedEnough = gesture.activated || dist >= DRAG_THRESHOLD_PX;
    const bounds = movedEnough ? readBounds(event, gesture) : before;
    const changed = movedEnough && (
      bounds.x !== before.x
      || bounds.y !== before.y
      || bounds.width !== before.width
      || bounds.height !== before.height
    );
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
              aria-label={region.title + '，' + region.description} style={style}>
              <header>
                <button type="button" className="topology-region-title nodrag nopan" aria-pressed={selected}
                  aria-label={region.title + '，查看区域属性'} data-movable={canEdit}
                  title={canEdit ? '点击选择区域，拖动标题移动区域及区内节点' : '查看区域属性'}
                  onClick={(event) => { event.stopPropagation(); onSelect(region); }}
                  onPointerDown={(event) => start(event, region, null)} onPointerMove={move}
                  onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
                  onLostPointerCapture={cancel}>
                  <i aria-hidden="true" style={{ backgroundColor: region.color }} />
                  <strong title={region.title}>{region.title}</strong><span>{region.description}</span>
                  {canEdit && <Move className="topology-region-move-icon" aria-hidden="true" />}
                </button>
              </header>
              {region.kind === 'manual' && (
                <div
                  className={`topology-region-body${isEditing ? ' is-editing nodrag nopan nowheel' : ''}`}
                  data-testid={`topology-region-body-${region.id}`}
                  onClick={(event) => {
                    if (isEditing) {
                      event.stopPropagation();
                      return;
                    }
                    event.stopPropagation();
                    onSelect(region);
                  }}
                  onDoubleClick={(event) => {
                    if (!canEdit) return;
                    event.stopPropagation();
                    onSelect(region);
                    onStartEdit?.(key);
                  }}
                >
                  {isEditing ? (
                    <InlineRegionEditor
                      initialValue={region.content ?? ''}
                      onCommit={(nextContent) => onContentChange?.(region, nextContent)}
                      onClose={() => onFinishEdit?.()}
                    />
                  ) : region.content ? (
                    <div className="topology-region-content">{region.content}</div>
                  ) : canEdit ? (
                    <span className="topology-region-placeholder">双击输入说明内容…</span>
                  ) : null}
                </div>
              )}
              {selected && canEdit && RESIZE_HANDLES.map(({ dir, label }) => (
                <button
                  key={dir}
                  type="button"
                  className={`topology-region-resize topology-region-resize-${dir} nodrag nopan`}
                  data-resize-handle={dir}
                  aria-label={label}
                  title={label}
                  tabIndex={-1}
                  onPointerDown={(event) => start(event, region, dir)}
                  onPointerMove={move}
                  onPointerUp={(event) => finish(event)}
                  onPointerCancel={(event) => finish(event, true)}
                  onLostPointerCapture={cancel}
                />
              ))}
            </section>
          );
        })}
      </div>
    </ViewportPortal>
  );
}
