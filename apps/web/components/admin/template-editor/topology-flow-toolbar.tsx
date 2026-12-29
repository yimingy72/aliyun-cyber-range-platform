'use client';

import type { RefObject } from 'react';
import { MAX_TOPOLOGY_REGIONS } from '@aliyun-cyber-range/scenario-runtime';
import { GitBranch, LayoutGrid, Map as MapIcon, Maximize, Maximize2, Minimize2, MousePointer2, Redo2, SquareDashed, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function TopologyFlowToolbar({
  toolbarRef, isReadonly, canChangeConnections, canEditRegions, editingDisabled, regionsCount,
  isConnectMode, isDrawingRegion, isFullscreen, fullscreenLabel, isMiniMapVisible, canUndo, canRedo,
  gestureHintOpen, gestureHintId, onGestureHintChange,
  onSelectMode, onConnectMode, onToggleDrawRegion, onLayoutAll, onUndo, onRedo, onFitView, onFullscreenToggle, onToggleMiniMap,
}: {
  toolbarRef: RefObject<HTMLDivElement | null>;
  isReadonly: boolean; canChangeConnections: boolean; canEditRegions: boolean; editingDisabled: boolean; regionsCount: number;
  isConnectMode: boolean; isDrawingRegion: boolean; isFullscreen: boolean; fullscreenLabel: string; isMiniMapVisible: boolean;
  canUndo: boolean; canRedo: boolean; gestureHintOpen: boolean; gestureHintId: string;
  onGestureHintChange: (open: boolean) => void;
  onSelectMode: () => void; onConnectMode: () => void; onToggleDrawRegion: () => void;
  onLayoutAll: () => void; onUndo: () => void; onRedo: () => void;
  onFitView: () => void; onFullscreenToggle: () => void; onToggleMiniMap: () => void;
}) {
  return (
    <div className="topology-flow-toolbar" data-testid="topology-flow-toolbar" role="toolbar" aria-label="拓扑工具" ref={toolbarRef}>
      {!isReadonly ? (
        <>
          <Button variant="ghost" aria-label="选择模式" aria-describedby={gestureHintOpen ? gestureHintId : undefined}
            aria-pressed={!isConnectMode && !isDrawingRegion} className="topology-flow-tool-button"
            data-active={!isConnectMode && !isDrawingRegion ? 'true' : 'false'}
            onFocus={() => onGestureHintChange(true)} onBlur={() => onGestureHintChange(false)}
            onPointerEnter={() => onGestureHintChange(true)} onPointerLeave={() => onGestureHintChange(false)}
            onClick={onSelectMode} type="button">
            <MousePointer2 aria-hidden="true" />
          </Button>
          {canChangeConnections ? (
            <Button variant="ghost" aria-label="连线模式" aria-pressed={isConnectMode} className="topology-flow-tool-button"
              data-active={isConnectMode ? 'true' : 'false'} onClick={onConnectMode} title="连线模式" type="button">
              <GitBranch aria-hidden="true" />
            </Button>
          ) : null}
          {canEditRegions ? (
            <Button variant="ghost" aria-label="说明画布" aria-pressed={isDrawingRegion}
              data-active={isDrawingRegion ? 'true' : 'false'} className="topology-flow-tool-button" type="button"
              disabled={editingDisabled || regionsCount >= MAX_TOPOLOGY_REGIONS}
              title="说明画布：拖拽划定区域并输入说明，或按 Enter 添加" onClick={onToggleDrawRegion}>
              <SquareDashed aria-hidden="true" />
            </Button>
          ) : null}
          <Button variant="ghost" aria-label="全部自动布局" disabled={editingDisabled} className="topology-flow-tool-button"
            onClick={onLayoutAll} title="按网络区域自动布局，保留每台多网卡主机的唯一节点" type="button">
            <LayoutGrid aria-hidden="true" />
          </Button>
          <Button variant="ghost" aria-label="撤销" disabled={editingDisabled || !canUndo} className="topology-flow-tool-button"
            onClick={onUndo} title="撤销" type="button">
            <Undo2 aria-hidden="true" />
          </Button>
          <Button variant="ghost" aria-label="重做" disabled={editingDisabled || !canRedo} className="topology-flow-tool-button"
            onClick={onRedo} title="重做" type="button">
            <Redo2 aria-hidden="true" />
          </Button>
        </>
      ) : null}
      <Button variant="ghost" aria-label="适应视图" className="topology-flow-tool-button" onClick={onFitView} title="适应视图" type="button">
        <Maximize aria-hidden="true" />
      </Button>
      <Button variant="ghost" aria-label={fullscreenLabel} aria-pressed={isFullscreen} className="topology-flow-tool-button"
        data-active={isFullscreen ? 'true' : 'false'} onClick={onFullscreenToggle} title={fullscreenLabel} type="button">
        {isFullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
      </Button>
      <Button variant="ghost" aria-label={isMiniMapVisible ? '隐藏导航图' : '显示导航图'} aria-pressed={isMiniMapVisible}
        className="topology-flow-tool-button topology-flow-mini-map-toggle" data-active={isMiniMapVisible ? 'true' : 'false'}
        onClick={onToggleMiniMap} title={isMiniMapVisible ? '隐藏导航图' : '显示导航图'} type="button">
        <MapIcon aria-hidden="true" />
      </Button>
      {gestureHintOpen ? (
        <p className="topology-flow-gesture-hint" id={gestureHintId} role="tooltip">
          空白处左键拖动平移画布，按住 Shift 拖动框选。拖动区域标题可一起移动成员。
        </p>
      ) : null}
    </div>
  );
}
