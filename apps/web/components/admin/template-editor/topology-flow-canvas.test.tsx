// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TopologyFlowCanvas } from './topology-flow-canvas';
import { AdminPageCache } from '../admin-page-cache';
import type { TemplateEdge } from './template-editor-screen';
import type { EcsTemplateNode, SwitchTemplateNode, TemplateNode } from '../../../lib/scenario-graph';

function getRuleBlock(styles: string, selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = styles.match(new RegExp(`${escapedSelector}\\s*\\{[\\s\\S]*?\\}`, 'm'));

  return match?.[0] ?? '';
}

function getAtRuleBlock(styles: string, atRule: string) {
  const atRuleStart = styles.indexOf(atRule);
  const openingBrace = styles.indexOf('{', atRuleStart);

  if (atRuleStart === -1 || openingBrace === -1) {
    return '';
  }

  let depth = 0;

  for (let index = openingBrace; index < styles.length; index += 1) {
    if (styles[index] === '{') {
      depth += 1;
    } else if (styles[index] === '}') {
      depth -= 1;

      if (depth === 0) {
        return styles.slice(openingBrace + 1, index);
      }
    }
  }

  return '';
}

const flowState = vi.hoisted(() => ({
  emitSelectionEvents: false,
  props: null as Record<string, any> | null,
  fitView: vi.fn(),
  nodeChanges: vi.fn(),
  screenToFlowPosition: vi.fn(({ x, y }: { x: number; y: number }) => ({ x: x - 40, y: y + 20 })),
  setViewport: vi.fn(),
  store: { getState: vi.fn(() => ({ userSelectionRect: null as object | null })), setState: vi.fn() },
}));

vi.mock('@xyflow/react', async () => {
  const ReactModule = await import('react');

  return {
    Background: () => <div data-testid="flow-background" />,
    ViewportPortal: ({children}: {children: React.ReactNode}) => <div data-testid="viewport-portal">{children}</div>,
    Controls: () => <div data-testid="flow-controls" />,
    Handle: () => null,
    MiniMap: ({
      className,
      pannable,
      zoomable,
    }: {
      className?: string;
      pannable?: boolean;
      zoomable?: boolean;
    }) => (
      <div
        data-class-name={className}
        data-pannable={pannable}
        data-testid="flow-mini-map"
        data-zoomable={zoomable}
      />
    ),
    Position: { Left: 'left', Right: 'right' },
    SelectionMode: { Partial: 'partial' },
    ReactFlow: ({ children, ...props }: { children: React.ReactNode } & Record<string, any>) => {
      flowState.props = props;

      ReactModule.useEffect(() => {
        if (!flowState.emitSelectionEvents) {
          return;
        }

        props.onSelectionChange?.({
          edges: props.edges.filter((edge: Record<string, any>) => edge.selected),
          nodes: props.nodes.filter((node: Record<string, any>) => node.selected),
        });
      }, [props.edges, props.nodes, props.onSelectionChange]);

      return <div className="react-flow__pane" data-testid="react-flow">{children}</div>;
    },
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="react-flow-provider">{children}</div>
    ),
    useNodesState: (initialNodes: Array<Record<string, any>>) => {
      const [localNodes, setLocalNodes] = ReactModule.useState(initialNodes);

      function onNodesChange(changes: Array<Record<string, any>>) {
        flowState.nodeChanges(changes);
        setLocalNodes((currentNodes) => currentNodes.map((node) => {
          const change = changes.find((item) => item.id === node.id);
          if (!change) {
            return node;
          }

          if (change.type === 'position' && change.position) {
            return { ...node, position: change.position };
          }

          if (change.type === 'select') {
            return { ...node, selected: change.selected };
          }

          return node;
        }));
      }

      return [localNodes, setLocalNodes, onNodesChange];
    },
    useReactFlow: () => ({
      fitView: flowState.fitView,
      screenToFlowPosition: flowState.screenToFlowPosition,
      setViewport: flowState.setViewport,
    }),
    useUpdateNodeInternals: () => vi.fn(),
    useStoreApi: () => flowState.store,
  };
});

const nodes: [SwitchTemplateNode, EcsTemplateNode] = [
  {
    id: 'switch-1',
    kind: 'switch',
    label: 'DMZ 交换机',
    zoneKey: 'dmz',
    cidr: '10.70.10.0/24',
    purpose: 'dmz',
    position: { x: 120, y: 80 },
  },
  {
    id: 'ecs-1',
    kind: 'ecs',
    label: 'Web ECS',
    zoneKey: 'dmz',
    role: 'web',
    privateIp: '10.70.10.10',
    exposePublic: false,
    image: 'aliyun_linux_3_x64_20G_alibase',
    dnatMappings: [],
    networkInterfaces: [],
    portGroups: [],
    initScript: '',
    imageStrategy: { mode: 'fixed', imageId: 'aliyun_linux_3_x64_20G_alibase' },
    instanceTypeStrategy: { mode: 'auto' },
    position: { x: 440, y: 210 },
  },
];

const edges: TemplateEdge[] = [{
  id: 'edge-switch-ecs',
  fromNodeId: 'switch-1',
  toNodeId: 'ecs-1',
  relationType: 'manual',
}];

const multiNetworkNodes: TemplateNode[] = [{
  ...nodes[0]!,
  id: 'switch-a',
  label: '交换机 A',
  position: { x: 120, y: 80 },
}, {
  ...nodes[0]!,
  id: 'switch-b',
  label: '交换机 B',
  zoneKey: 'office',
  cidr: '10.70.20.0/24',
  position: { x: 120, y: 280 },
}, {
  ...nodes[1]!,
  id: 'ecs-1',
  label: '双网卡 ECS',
  position: { x: 440, y: 180 },
}];

const multiNetworkEdges: TemplateEdge[] = [{
  id: 'edge-switch-a-ecs',
  fromNodeId: 'switch-a',
  toNodeId: 'ecs-1',
  relationType: 'manual',
}, {
  id: 'edge-switch-b-ecs',
  fromNodeId: 'switch-b',
  toNodeId: 'ecs-1',
  relationType: 'manual',
}];

function createCanvasProps() {
  return {
    edges,
    nodes,
    onAddNode: vi.fn(),
    onConnect: vi.fn(),
    onDeleteSelection: vi.fn(),
    onLayoutAll: vi.fn(),
    onNodeActivate: vi.fn(),
    onPositionsCommit: vi.fn(),
    onRedo: vi.fn(),
    onSelectionChange: vi.fn(),
    onUndo: vi.fn(),
    onViewportCommit: vi.fn(),
    selection: { nodeIds: [], edgeIds: [] },
    viewport: { x: -80, y: 40, zoom: 1.2 },
  };
}

let fullscreenElement: Element | null = null;
let fullscreenRequestTarget: Element | null = null;
const requestFullscreen = vi.fn();
const exitFullscreen = vi.fn();

beforeEach(() => {
  class PointerEventMock extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  vi.stubGlobal('PointerEvent', PointerEventMock);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  HTMLElement.prototype.setPointerCapture = vi.fn();
  fullscreenElement = null;
  fullscreenRequestTarget = null;
  requestFullscreen.mockImplementation(function requestFullscreenMock(this: Element) {
    fullscreenRequestTarget = this;
  });
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    get: () => fullscreenElement,
  });
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value: requestFullscreen,
  });
  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true,
    value: exitFullscreen,
  });
});

afterEach(() => {
  cleanup();
  flowState.emitSelectionEvents = false;
  fullscreenElement = null;
  fullscreenRequestTarget = null;
  requestFullscreen.mockReset();
  exitFullscreen.mockReset();
  flowState.props = null;
  flowState.fitView.mockReset();
  flowState.nodeChanges.mockReset();
  flowState.screenToFlowPosition.mockClear();
  flowState.screenToFlowPosition.mockImplementation(({ x, y }) => ({ x: x - 40, y: y + 20 }));
  flowState.setViewport.mockReset();
  flowState.store.getState.mockReturnValue({ userSelectionRect: null });
  flowState.store.setState.mockReset();
  vi.unstubAllGlobals();
});

describe('TopologyFlowCanvas', () => {
  it('passes the actual canvas dimensions to the shared network layout',()=>{
    const props=createCanvasProps();render(<TopologyFlowCanvas {...props}/>);
    vi.spyOn(screen.getByTestId('topology-flow-canvas'),'getBoundingClientRect').mockReturnValue({width:720,height:900,x:0,y:0,top:0,left:0,bottom:900,right:720,toJSON:()=>({})});
    fireEvent.click(screen.getByRole('button',{name:'全部自动布局'}));
    expect(props.onLayoutAll).toHaveBeenCalledWith({width:720,height:900});
  });
  it('默认保持资源工具轨收缩，并使用 React Flow 无限画布部件', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    expect(screen.getByTestId('react-flow-provider')).toBeTruthy();
    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('false');
    expect(screen.getByTestId('flow-background')).toBeTruthy();
    expect(screen.getByTestId('flow-controls')).toBeTruthy();
    expect(screen.queryByTestId('flow-mini-map')).toBeNull();
    expect(screen.getByRole('button', { name: '显示导航图' }).getAttribute('aria-pressed')).toBe('false');
    expect(flowState.props).toMatchObject({
      multiSelectionKeyCode: ['Shift', 'Meta', 'Control'],
      minZoom: 0.1,
      onlyRenderVisibleElements: true,
      panActivationKeyCode: 'Space',
      panOnDrag: true,
      selectionKeyCode: 'Shift',
      selectionOnDrag: false,
      selectionMode: 'partial',
    });
  });

  it('新建空拓扑自动展开资源面板，并使用较保守的初始适应视图', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} nodes={[]} />);

    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('true');
    expect(flowState.props?.fitViewOptions).toMatchObject({
      maxZoom: 1.2,
      padding: 0.2,
    });
  });

  it('将多交换机到同一 ECS 的边作为独立网络路由端点传给 React Flow', () => {
    render(
      <TopologyFlowCanvas
        {...createCanvasProps()}
        nodes={multiNetworkNodes}
        edges={multiNetworkEdges}
      />,
    );

    expect(flowState.props?.edges).toMatchObject([{
      id: 'edge-switch-a-ecs',
      type: 'topology-network',
      targetHandle: 'target-edge-switch-a-ecs',
    }, {
      id: 'edge-switch-b-ecs',
      type: 'topology-network',
      targetHandle: 'target-edge-switch-b-ecs',
    }]);
    expect(flowState.props?.nodes.find((node: { id: string }) => node.id === 'ecs-1')?.data.targetPorts)
      .toHaveLength(2);
  });

  it('边变化时同步节点端点布局', async () => {
    const { rerender } = render(
      <TopologyFlowCanvas
        {...createCanvasProps()}
        nodes={multiNetworkNodes}
        edges={[multiNetworkEdges[0]!]}
      />,
    );

    rerender(
      <TopologyFlowCanvas
        {...createCanvasProps()}
        nodes={multiNetworkNodes}
        edges={multiNetworkEdges}
      />,
    );

    await waitFor(() => {
      expect(flowState.props?.nodes.find((node: { id: string }) => node.id === 'ecs-1')?.data.targetPorts)
        .toHaveLength(2);
      expect(flowState.props?.nodes.find((node: { id: string }) => node.id === 'ecs-1')?.style.height).toBe(136);
    });
  });

  it('仅在视口动作结束后提交视口，并把有效连线交给编辑器', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    expect(flowState.props?.onMove).toBeUndefined();
    flowState.props?.onConnect({ source: 'switch-1', target: 'ecs-1' });
    flowState.props?.onConnect({ source: null, target: 'ecs-1' });
    flowState.props?.onMoveEnd(null, { x: -80, y: 40, zoom: 1.2 });

    expect(canvasProps.onConnect).toHaveBeenCalledOnce();
    expect(canvasProps.onConnect).toHaveBeenCalledWith({ source: 'switch-1', target: 'ecs-1' });
    expect(canvasProps.onViewportCommit).toHaveBeenCalledOnce();
    expect(canvasProps.onViewportCommit).toHaveBeenCalledWith({ x: -80, y: 40, zoom: 1.2 });
  });

  it('在节点拖动结束时一次提交所有移动节点的位置', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    flowState.props?.onNodeDragStop(new MouseEvent('mouseup'), {}, [
      { id: 'switch-1', position: { x: 180, y: 120 } },
      { id: 'ecs-1', position: { x: 500, y: 250 } },
    ]);

    expect(canvasProps.onPositionsCommit).toHaveBeenCalledWith([
      { id: 'switch-1', position: { x: 180, y: 120 } },
      { id: 'ecs-1', position: { x: 500, y: 250 } },
    ]);
  });

  it('moves an automatically derived network region and its members in world coordinates', async () => {
    const props = createCanvasProps();
    flowState.screenToFlowPosition.mockImplementation(({ x, y }) => ({ x: (x - 80) / 2, y: (y + 40) / 2 }));
    render(<TopologyFlowCanvas {...props} />);
    const title = screen.getByRole('button', { name: '10.70.10.0/24，查看区域属性' });
    expect(title.getAttribute('data-movable')).toBe('true');
    fireEvent.pointerDown(title, { pointerId: 7, clientX: 100, clientY: 200, button: 0 });
    fireEvent.pointerMove(title, { pointerId: 7, clientX: 220, clientY: 280 });
    await waitFor(() => expect(flowState.props?.nodes[0].position).toEqual({ x: 180, y: 120 }));
    expect(props.onPositionsCommit).not.toHaveBeenCalled();
    fireEvent.pointerUp(title, { pointerId: 7, clientX: 220, clientY: 280 });
    expect(props.onPositionsCommit).toHaveBeenCalledExactlyOnceWith([
      { id: 'switch-1', position: { x: 180, y: 120 } },
      { id: 'ecs-1', position: { x: 500, y: 250 } },
    ]);
    expect(props.onSelectionChange).toHaveBeenCalledWith({ nodeIds: [], edgeIds: [], regionKey: 'network:zone/switch-1' });
  });

  it('commits a manual region and fully enclosed nodes together while excluding external nodes', () => {
    const props = createCanvasProps();
    const onRegionsChange = vi.fn();
    const region = { kind: 'manual' as const, id: 'manual-1', title: '业务区', color: '#2765a8', borderStyle: 'solid' as const,
      fill: 'tint' as const, x: 80.25, y: 0.5, width: 720, height: 400 };
    render(<TopologyFlowCanvas {...props} nodes={[...nodes, { ...nodes[1], id: 'outside', position: { x: 900, y: 600 } }]}
      regions={[region]} onRegionsChange={onRegionsChange} />);
    const title = screen.getByRole('button', { name: '业务区，查看区域属性' });
    fireEvent.pointerDown(title, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(title, { clientX: 180, clientY: 240 });
    expect(props.onPositionsCommit).toHaveBeenCalledExactlyOnceWith([
      { id: 'switch-1', position: { x: 200, y: 120 } },
      { id: 'ecs-1', position: { x: 520, y: 250 } },
    ], [{ ...region, x: 160.25, y: 40.5 }]);
    expect(onRegionsChange).not.toHaveBeenCalled();
  });

  it('keeps region gestures out of connection, drawing, busy, and read-only interactions', () => {
    const props = createCanvasProps();
    const { rerender } = render(<TopologyFlowCanvas {...props} onRegionsChange={vi.fn()} />);
    const title = () => screen.getByRole('button', { name: '10.70.10.0/24，查看区域属性' });
    function tryMove() {
      fireEvent.pointerDown(title(), { clientX: 100, clientY: 200 });
      fireEvent.pointerUp(title(), { clientX: 180, clientY: 240 });
    }
    fireEvent.click(screen.getByRole('button', { name: '连线模式' }));
    expect(title().getAttribute('data-movable')).toBe('false');
    tryMove();
    fireEvent.click(screen.getByRole('button', { name: '说明画布' }));
    expect(flowState.props?.nodesDraggable).toBe(false);
    expect(flowState.props?.panOnDrag).toBe(false);
    tryMove();
    rerender(<TopologyFlowCanvas {...props} editingDisabled onRegionsChange={vi.fn()} />);
    tryMove();
    rerender(<TopologyFlowCanvas {...props} mode="readonly" onRegionsChange={vi.fn()} />);
    tryMove();
    expect(props.onPositionsCommit).not.toHaveBeenCalled();
  });

  it('resizes a manual region without moving nodes and cancels an interrupted resize', () => {
    const props = createCanvasProps();
    const onRegionsChange = vi.fn();
    const region = { kind: 'manual' as const, id: 'manual-1', title: '业务区', color: '#2765a8', borderStyle: 'solid' as const,
      fill: 'tint' as const, x: 80, y: 0, width: 720, height: 400 };
    render(<TopologyFlowCanvas {...props} regions={[region]} onRegionsChange={onRegionsChange}
      selection={{ nodeIds: [], edgeIds: [], regionKey: 'manual:manual-1' }} />);
    const resize = screen.getByRole('button', { name: '拖动调整区域大小' });
    fireEvent.pointerDown(resize, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(resize, { clientX: 180, clientY: 240 });
    expect(onRegionsChange).toHaveBeenCalledExactlyOnceWith([{ ...region, width: 800, height: 440 }]);
    expect(props.onPositionsCommit).not.toHaveBeenCalled();
    fireEvent.pointerDown(resize, { clientX: 100, clientY: 200 });
    fireEvent.pointerMove(resize, { clientX: 180, clientY: 240 });
    fireEvent.pointerCancel(resize);
    fireEvent.pointerUp(resize, { clientX: 180, clientY: 240 });
    expect(onRegionsChange).toHaveBeenCalledTimes(1);
  });

  it('使用本地受控节点状态处理拖动和选择，并在外部节点或连线模式变更时同步', async () => {
    const canvasProps = createCanvasProps();
    const { rerender } = render(<TopologyFlowCanvas {...canvasProps} />);

    flowState.props?.onNodesChange([{
      id: 'switch-1',
      position: { x: 260, y: 140 },
      type: 'position',
    }]);

    await waitFor(() => expect(flowState.props?.nodes[0].position).toEqual({ x: 260, y: 140 }));
    expect(flowState.nodeChanges).toHaveBeenCalledOnce();
    expect(canvasProps.onPositionsCommit).not.toHaveBeenCalled();

    const externalNodes = nodes.map((node) => node.id === 'switch-1'
      ? { ...node, position: { x: 320, y: 180 } }
      : node);
    rerender(<TopologyFlowCanvas {...canvasProps} nodes={externalNodes} />);

    await waitFor(() => expect(flowState.props?.nodes[0].position).toEqual({ x: 320, y: 180 }));

    fireEvent.click(screen.getByRole('button', { name: '连线模式' }));
    await waitFor(() => expect(flowState.props?.nodes[0].data.connectMode).toBe(true));
  });

  it('把选中的节点和边上报给编辑器', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    flowState.props?.onSelectionChange({
      edges: [{ id: 'edge-switch-ecs' }],
      nodes: [{ id: 'switch-1' }, { id: 'ecs-1' }],
    });

    expect(canvasProps.onSelectionChange).toHaveBeenCalledWith({
      edgeIds: ['edge-switch-ecs'],
      nodeIds: ['switch-1', 'ecs-1'],
    });
  });

  it('点击连线时只选中该边，并保留可点击命中区', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    expect(flowState.props?.edges[0]).toMatchObject({
      id: 'edge-switch-ecs',
      selectable: true,
      focusable: true,
      interactionWidth: 24,
    });
    expect(flowState.props?.onEdgeClick).toEqual(expect.any(Function));

    flowState.props?.onEdgeClick?.(
      { ctrlKey: false, metaKey: false, shiftKey: false },
      { id: 'edge-switch-ecs' },
    );

    expect(canvasProps.onSelectionChange).toHaveBeenCalledWith({
      edgeIds: ['edge-switch-ecs'],
      nodeIds: [],
    });
  });

  it('将 Delete、撤销和重做快捷键转交给动作回调', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);
    const flow = screen.getByTestId('react-flow');

    fireEvent.keyDown(flow, { key: 'Delete' });
    fireEvent.keyDown(flow, { key: 'Backspace' });
    fireEvent.keyDown(flow, { key: 'z', metaKey: true });
    fireEvent.keyDown(flow, { key: 'z', metaKey: true, shiftKey: true });

    expect(canvasProps.onDeleteSelection).toHaveBeenCalledTimes(2);
    expect(canvasProps.onUndo).toHaveBeenCalledOnce();
    expect(canvasProps.onRedo).toHaveBeenCalledOnce();
  });

  it('在窗口级监听删除快捷键，避免未聚焦时无法删除选中资源', () => {
    const canvasProps = createCanvasProps();
    render(
      <TopologyFlowCanvas
        {...canvasProps}
        selection={{ nodeIds: [], edgeIds: ['edge-switch-ecs'] }}
      />,
    );

    fireEvent.keyDown(window, { key: 'Delete' });
    fireEvent.keyDown(window, { key: 'Backspace' });

    expect(canvasProps.onDeleteSelection).toHaveBeenCalledTimes(2);
  });

  it('只删除当前可见保留编辑器中的选择，不修改隐藏页面', () => {
    const first = createCanvasProps();
    const second = createCanvasProps();
    const createPage = (route: string) => <TopologyFlowCanvas {...(route.endsWith('/a') ? first : second)} />;
    const { rerender } = render(
      <AdminPageCache createPage={createPage} pathname="/admin/scenarios/a">{null}</AdminPageCache>,
    );
    rerender(<AdminPageCache createPage={createPage} pathname="/admin/scenarios/b">{null}</AdminPageCache>);

    fireEvent.keyDown(window, { key: 'Delete' });
    expect(first.onDeleteSelection).not.toHaveBeenCalled();
    expect(second.onDeleteSelection).toHaveBeenCalledOnce();

    rerender(<AdminPageCache createPage={createPage} pathname="/admin/scenarios/a">{null}</AdminPageCache>);
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(first.onDeleteSelection).toHaveBeenCalledOnce();
    expect(second.onDeleteSelection).toHaveBeenCalledOnce();
  });

  it('按 Escape 清空本地节点选中并上报空选择', async () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    flowState.props?.onNodesChange([{ id: 'switch-1', selected: true, type: 'select' }]);
    await waitFor(() => expect(flowState.props?.nodes[0].selected).toBe(true));

    fireEvent.keyDown(screen.getByTestId('react-flow'), { key: 'Escape' });

    await waitFor(() => expect(flowState.props?.nodes[0].selected).toBe(false));
    expect(canvasProps.onSelectionChange).toHaveBeenCalledWith({ edgeIds: [], nodeIds: [] });
    expect(canvasProps.onDeleteSelection).not.toHaveBeenCalled();
    expect(canvasProps.onUndo).not.toHaveBeenCalled();
    expect(canvasProps.onRedo).not.toHaveBeenCalled();
    expect(flowState.fitView).not.toHaveBeenCalled();
  });

  it('将资源拖放坐标转换为世界坐标后请求添加，并拒绝其他 MIME 类型', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    const preventDefault = vi.fn();
    const getData = vi.fn((format: string) => format === 'application/x-topology-node-kind' ? 'ecs' : '');
    flowState.props?.onDrop({
      clientX: 240,
      clientY: 180,
      dataTransfer: { getData },
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(getData).toHaveBeenCalledWith('application/x-topology-node-kind');
    expect(flowState.screenToFlowPosition).toHaveBeenCalledWith({ x: 240, y: 180 });
    expect(canvasProps.onAddNode).toHaveBeenCalledWith('ecs', { x: 200, y: 200 });

    flowState.props?.onDrop({
      clientX: 80,
      clientY: 60,
      dataTransfer: { getData: () => 'unknown' },
      preventDefault: vi.fn(),
    });
    expect(canvasProps.onAddNode).toHaveBeenCalledOnce();
  });

  it('连线模式传入节点，工具栏保留全部布局并移除局部布局与专注模式', async () => {
    const canvasProps = createCanvasProps();
    const { rerender } = render(<TopologyFlowCanvas {...canvasProps} />);
    const initialNodeTypes = flowState.props?.nodeTypes;
    const workbench = screen.getByTestId('topology-flow-workbench');

    fireEvent.click(screen.getByRole('button', { name: '连线模式' }));

    expect(workbench.getAttribute('data-connect-mode')).toBe('true');
    expect(flowState.props?.nodes[0].data.connectMode).toBe(true);
    expect(flowState.props?.panOnDrag).toBe(true);
    expect(flowState.props?.selectionOnDrag).toBe(false);
    expect(flowState.props?.selectionKeyCode).toBeNull();
    expect(screen.getByRole('button', { name: '选择模式' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: '连线模式' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '选择模式' }));
    expect(screen.getByRole('button', { name: '选择模式' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '连线模式' }).getAttribute('aria-pressed')).toBe('false');
    expect(flowState.props?.panOnDrag).toBe(true);
    expect(flowState.props?.selectionKeyCode).toBe('Shift');

    fireEvent.click(screen.getByRole('button', { name: '全部自动布局' }));

    expect(canvasProps.onLayoutAll).toHaveBeenCalledOnce();
    await waitFor(() => expect(flowState.fitView).toHaveBeenCalledWith({
      duration: 180,
      maxZoom: 1.2,
      padding: 0.2,
    }));

    fireEvent.click(screen.getByRole('button', { name: '适应视图' }));
    expect(flowState.fitView).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: '选中自动布局' })).toBeNull();
    expect(screen.queryByRole('button', { name: '切换专注模式' })).toBeNull();

    rerender(<TopologyFlowCanvas {...canvasProps} nodes={[...nodes]} />);
    expect(flowState.props?.nodeTypes).toBe(initialNodeTypes);

    for (const name of ['选择模式', '连线模式', '全部自动布局', '撤销', '重做', '适应视图', '进入全屏编辑模式', '显示导航图']) {
      const button = screen.getByRole('button', { name });
      expect(button.getAttribute('title')).toBe(name === '全部自动布局' ? '按网络区域自动布局，保留每台多网卡主机的唯一节点'
        : name === '选择模式' ? null : name);
      expect(button.getAttribute('aria-label')).toBe(name);
    }
    fireEvent.focus(screen.getByRole('button', { name: '选择模式' }));
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toContain('空白处左键拖动平移画布，按住 Shift 拖动框选');
    expect(hint.textContent).toContain('拖动区域标题可一起移动成员');
    const toolbar = screen.getByRole('toolbar', { name: '拓扑工具' });
    expect(screen.getByRole('button', { name: '显示导航图' }).closest('[role="toolbar"]')).toBe(toolbar);
    expect(hint.closest('[role="toolbar"]')).toBe(toolbar);
    expect(screen.getByRole('button', { name: '选择模式' }).getAttribute('aria-describedby')).toBe(hint.id);
    expect([...toolbar.querySelectorAll('button')].every(button => Boolean(button.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(screen.getByRole('button', { name: '选择模式' }));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.pointerLeave(screen.getByRole('button', { name: '选择模式' }));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('按需显示紧凑导航图', () => {
    const canvasProps = createCanvasProps();
    render(<TopologyFlowCanvas {...canvasProps} />);

    fireEvent.click(screen.getByRole('button', { name: '显示导航图' }));

    expect(screen.getByTestId('flow-mini-map')).toMatchObject({
      dataset: {
        className: 'topology-flow-mini-map',
        pannable: 'true',
        zoomable: 'true',
      },
    });
    expect(screen.getByRole('button', { name: '隐藏导航图' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '隐藏导航图' }));

    expect(screen.queryByTestId('flow-mini-map')).toBeNull();
    expect(screen.getByRole('button', { name: '显示导航图' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('只读模式保留选择、平移、缩放、全屏和导航图，并禁止结构编辑', async () => {
    const canvasProps = createCanvasProps();
    render(
      <div className="instance-detail-three-column" data-testid="instance-detail-three-column">
        <TopologyFlowCanvas
          {...canvasProps}
          fullscreenTargetSelector=".instance-detail-three-column"
          mode="readonly"
        />
      </div>,
    );

    const workbench = screen.getByTestId('topology-flow-workbench');
    expect(workbench.getAttribute('data-mode')).toBe('readonly');
    expect(flowState.props).toMatchObject({
      nodesConnectable: false,
      nodesDraggable: false,
      panOnDrag: true,
      selectionOnDrag: false,
    });
    expect(screen.queryByRole('button', { name: '连线模式' })).toBeNull();
    expect(screen.queryByRole('button', { name: '全部自动布局' })).toBeNull();
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重做' })).toBeNull();

    flowState.props?.onConnect({ source: 'switch-1', target: 'ecs-1' });
    flowState.props?.onDrop({
      clientX: 240,
      clientY: 180,
      dataTransfer: { getData: () => 'ecs' },
      preventDefault: vi.fn(),
    });
    flowState.props?.onNodeDragStop(new MouseEvent('mouseup'), {}, [
      { id: 'switch-1', position: { x: 260, y: 140 } },
    ]);
    fireEvent.keyDown(workbench, { key: 'Delete' });
    fireEvent.keyDown(workbench, { key: 'z', metaKey: true });

    expect(canvasProps.onConnect).not.toHaveBeenCalled();
    expect(canvasProps.onAddNode).not.toHaveBeenCalled();
    expect(canvasProps.onPositionsCommit).not.toHaveBeenCalled();
    expect(canvasProps.onDeleteSelection).not.toHaveBeenCalled();
    expect(canvasProps.onUndo).not.toHaveBeenCalled();

    fireEvent.keyDown(workbench, { key: 'f' });
    expect(flowState.fitView).toHaveBeenCalledOnce();

    flowState.props?.onSelectionChange({
      edges: [],
      nodes: [{ id: 'switch-1' }],
    });
    expect(canvasProps.onSelectionChange).toHaveBeenCalledWith({
      edgeIds: [],
      nodeIds: ['switch-1'],
    });

    fireEvent.keyDown(workbench, { key: 'Escape' });
    await waitFor(() => expect(canvasProps.onSelectionChange).toHaveBeenLastCalledWith({
      edgeIds: [],
      nodeIds: [],
    }));

    fireEvent.click(screen.getByRole('button', { name: '显示导航图' }));
    expect(screen.getByTestId('flow-mini-map')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '全屏查看' }));
    expect(fullscreenRequestTarget).toBe(screen.getByTestId('instance-detail-three-column'));
  });

  it('resizes a network zone container while clamping to enclosed nodes and persisting custom bounds', () => {
    const props = createCanvasProps();
    const onRegionsChange = vi.fn();
    render(<TopologyFlowCanvas {...props} onRegionsChange={onRegionsChange}
      selection={{ nodeIds: [], edgeIds: [], regionKey: 'network:zone/switch-1' }} />);
    const resizeSe = screen.getByRole('button', { name: '拖动调整区域大小' });
    // Expanding outward succeeds
    fireEvent.pointerDown(resizeSe, { pointerId: 2, clientX: 100, clientY: 100, button: 0 });
    fireEvent.pointerUp(resizeSe, { pointerId: 2, clientX: 240, clientY: 190, button: 0 });
    expect(onRegionsChange).toHaveBeenCalledTimes(1);
    const saved = onRegionsChange.mock.calls[0]![0][0];
    expect(saved).toMatchObject({ kind: 'network', id: 'zone/switch-1' });
    expect(saved.width).toBeGreaterThan(590);
    expect(saved.height).toBeGreaterThan(290);

    // Trying to shrink smaller than enclosed nodes clamps cleanly and produces no-op
    onRegionsChange.mockClear();
    fireEvent.pointerDown(resizeSe, { pointerId: 3, clientX: 300, clientY: 300, button: 0 });
    fireEvent.pointerUp(resizeSe, { pointerId: 3, clientX: -500, clientY: -500, button: 0 });
    expect(onRegionsChange).not.toHaveBeenCalled();
  });

  it('supports inline multiline editing on manual note canvas without Backspace/Delete removing nodes', () => {
    const props = createCanvasProps();
    const onRegionsChange = vi.fn();
    const note = {
      kind: 'manual' as const, id: 'note-1', title: '靶场说明', color: '#1f5fbf',
      borderStyle: 'dashed' as const, fill: 'tint' as const, x: 20, y: 20, width: 320, height: 180,
      content: '初始说明',
    };
    render(<TopologyFlowCanvas {...props} regions={[note]} onRegionsChange={onRegionsChange}
      selection={{ nodeIds: [], edgeIds: [], regionKey: 'manual:note-1' }} />);

    fireEvent.doubleClick(screen.getByTestId('topology-region-body-note-1'));
    const editor = screen.getByRole('textbox', { name: '说明画布正文' }) as HTMLTextAreaElement;
    expect(editor.value).toBe('初始说明');

    fireEvent.keyDown(editor, { key: 'Backspace' });
    fireEvent.keyDown(editor, { key: 'Delete' });
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(props.onDeleteSelection).not.toHaveBeenCalled();
    expect(onRegionsChange).not.toHaveBeenCalled();

    fireEvent.change(editor, { target: { value: '第一行说明\n第二行攻防路线' } });
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(onRegionsChange).toHaveBeenCalledExactlyOnceWith([{
      ...note, content: '第一行说明\n第二行攻防路线',
    }]);
  });
});
