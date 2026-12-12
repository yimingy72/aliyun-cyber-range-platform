// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TopologyFlowResourceRail } from './topology-flow-resource-rail';

afterEach(() => {
  cleanup();
});

describe('TopologyFlowResourceRail', () => {
  it('默认保持资源工具轨收缩，并可展开和关闭资源面板', () => {
    render(<TopologyFlowResourceRail onAddNode={vi.fn()} />);

    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('false');
    const openButton = screen.getByRole('button', { name: '打开资源面板' });
    expect(openButton.getAttribute('title')).toBe('打开资源面板');
    expect(openButton.getAttribute('aria-expanded')).toBe('false');
    const paletteId = openButton.getAttribute('aria-controls');
    expect(paletteId).toMatch(/^topology-resource-palette-/);
    expect(screen.queryByTestId('topology-resource-palette')).toBeNull();

    fireEvent.click(openButton);

    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('true');
    const palette = screen.getByTestId('topology-resource-palette');
    expect(palette.getAttribute('id')).toBe(paletteId);
    expect(screen.getByRole('button', { name: '关闭资源面板' }).getAttribute('title')).toBe('关闭资源面板');
    expect(screen.getByRole('button', { name: '关闭资源面板' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '关闭资源面板' }));

    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('false');
    expect(screen.queryByTestId('topology-resource-palette')).toBeNull();
  });

  it('允许新建拓扑默认展开资源面板', () => {
    render(<TopologyFlowResourceRail initialExpanded onAddNode={vi.fn()} />);

    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: '关闭资源面板' })).toBeTruthy();
    expect(screen.getByTestId('topology-resource-palette')).toBeTruthy();
  });

  it('点击 ECS 主机时请求添加 ecs 节点', () => {
    const onAddNode = vi.fn();
    render(<TopologyFlowResourceRail onAddNode={onAddNode} />);

    fireEvent.click(screen.getByRole('button', { name: '打开资源面板' }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 主机/ }));

    expect(onAddNode).toHaveBeenCalledWith('ecs');
  });

  it('资源面板仅呈现 router、switch 和 ecs，并在拖动时写入节点类型', () => {
    render(<TopologyFlowResourceRail onAddNode={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '打开资源面板' }));

    const resourceButtons = screen.getAllByTestId('topology-resource-entry');
    expect(resourceButtons.map((entry) => entry.getAttribute('data-kind'))).toEqual(['router', 'switch', 'ecs']);

    const dataTransfer = {
      effectAllowed: '',
      setData: vi.fn(),
    };
    fireEvent.dragStart(screen.getByRole('button', { name: /ECS 主机/ }), { dataTransfer });

    expect(dataTransfer.effectAllowed).toBe('move');
    expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-topology-node-kind', 'ecs');
  });

  it('只读时仍可收缩资源面板，但禁止创建和拖放资源', () => {
    const onAddNode = vi.fn();
    render(<TopologyFlowResourceRail disabled initialExpanded onAddNode={onAddNode} />);

    const ecsButton = screen.getByRole('button', { name: /ECS 主机/ });
    expect(ecsButton.getAttribute('disabled')).not.toBeNull();
    expect(ecsButton.getAttribute('draggable')).toBe('false');

    fireEvent.click(ecsButton);
    fireEvent.dragStart(ecsButton, {
      dataTransfer: {
        effectAllowed: '',
        setData: vi.fn(),
      },
    });
    expect(onAddNode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '关闭资源面板' }));
    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '打开资源面板' }));
    expect(screen.getByTestId('topology-resource-rail').getAttribute('data-expanded')).toBe('true');
  });

  it('通过 aria-describedby 保留资源描述', () => {
    render(<TopologyFlowResourceRail onAddNode={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '打开资源面板' }));

    const ecsButton = screen.getByRole('button', { name: /ECS 主机/ });
    const descriptionId = ecsButton.getAttribute('aria-describedby');

    expect(descriptionId).toContain('topology-resource-palette-');
    expect(document.getElementById(descriptionId ?? '')?.textContent).toBe('虚拟计算节点');
  });

  it('gives cached editor instances independent palette and description IDs', () => {
    render(<><TopologyFlowResourceRail initialExpanded onAddNode={vi.fn()} /><TopologyFlowResourceRail initialExpanded onAddNode={vi.fn()} /></>);
    const buttons = screen.getAllByRole('button', { name: '关闭资源面板' });
    expect(new Set(buttons.map(button => button.getAttribute('aria-controls'))).size).toBe(2);
    const descriptions = screen.getAllByRole('button', { name: 'ECS 主机' }).map(button => button.getAttribute('aria-describedby'));
    expect(new Set(descriptions).size).toBe(2);
    descriptions.forEach(id => expect(document.getElementById(id!)?.textContent).toBe('虚拟计算节点'));
  });
});
