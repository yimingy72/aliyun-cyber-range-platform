import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TableRow } from '@/components/ui/table';

import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableRevalidationNotice,
  AdminDataTableState,
  AdminDataTableText,
} from './admin-data-table';

class ResizeObserverMock {
  private static readonly observers = new Set<ResizeObserverMock>();
  private readonly elements = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    ResizeObserverMock.observers.add(this);
  }

  disconnect() {
    ResizeObserverMock.observers.delete(this);
  }

  observe(element: Element) {
    this.elements.add(element);
  }

  unobserve(element: Element) {
    this.elements.delete(element);
  }

  static notify(element: Element) {
    for (const observer of ResizeObserverMock.observers) {
      if (observer.elements.has(element)) {
        observer.callback([{ target: element } as ResizeObserverEntry], observer as unknown as ResizeObserver);
      }
    }
  }
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const instanceColumns = [
  { id: 'name', label: '实例名称', priority: 'primary' as const },
  { id: 'image', label: '镜像', priority: 'secondary' as const },
  { id: 'status', label: '状态', priority: 'primary' as const },
  { id: 'actions', label: '操作', priority: 'primary' as const, align: 'right' as const },
];

describe('AdminDataTable', () => {
  it('keeps feature columns visible while the table body is empty', () => {
    render(
      <AdminDataTable columns={instanceColumns} label="实例列表">
        {(columns) => (
          <AdminDataTableState
            columns={columns}
            description="创建后，实例状态会显示在这里。"
            title="还没有实例"
            variant="empty"
          />
        )}
      </AdminDataTable>,
    );

    expect(screen.getByRole('columnheader', { name: '实例名称' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(screen.getByText('还没有实例')).toBeTruthy();
  });

  it('reports a retained snapshot as busy without replacing table rows', () => {
    const columns = [{ id: 'name', label: '实例名称', priority: 'primary' as const }];

    render(
      <AdminDataTable columns={columns} isRefreshing label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>alpha</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    expect(screen.getByRole('table', { name: '实例列表' }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('alpha')).toBeTruthy();
  });

  it('keeps retained rows with one compact retry notice after a refresh failure', () => {
    const retry = vi.fn();
    const columns = [{ id: 'name', label: '实例名称', priority: 'primary' as const }];

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <>
            <AdminDataTableRevalidationNotice
              columns={tableColumns}
              description="实例列表刷新失败。"
              onRetry={retry}
            />
            <TableRow>
              <AdminDataTableCell column={tableColumns[0]}>alpha</AdminDataTableCell>
            </TableRow>
          </>
        )}
      </AdminDataTable>,
    );

    expect(screen.getByRole('alert').textContent).toContain('正在显示上次成功加载的数据。');
    expect(screen.getByText('alpha')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('announces refresh immediately, delays only the visual indicator, and keys a completed body replacement', () => {
    const columns = [{ id: 'name', label: '实例名称', priority: 'primary' as const }];
    const { rerender } = render(
      <AdminDataTable columns={columns} contentVersion={1} isRefreshing label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>alpha</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const table = screen.getByRole('table', { name: '实例列表' });
    const frame = table.closest('[data-slot="admin-data-table-frame"]');
    const firstBody = table.querySelector('tbody');

    expect(table.getAttribute('aria-busy')).toBe('true');
    expect(frame?.getAttribute('data-refreshing')).toBe('true');
    expect(frame?.querySelector('.admin-data-table-refresh-indicator')).toBeTruthy();
    expect(firstBody?.className).toContain('admin-data-table-body-enter');

    rerender(
      <AdminDataTable columns={columns} contentVersion={2} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>bravo</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const completedTable = screen.getByRole('table', { name: '实例列表' });

    expect(screen.getByText('bravo')).toBeTruthy();
    expect(completedTable.getAttribute('aria-busy')).toBeNull();
    expect(completedTable.querySelector('tbody')).not.toBe(firstBody);
  });

  it('wraps feature columns in the shared neutral table frame', () => {
    render(
      <AdminDataTable columns={instanceColumns} label="实例列表">
        {(columns) => (
          <TableRow>
            <AdminDataTableCell column={columns[0]}>alpha</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const table = screen.getByRole('table', { name: '实例列表' });
    const frame = table.closest('[data-slot="admin-data-table-frame"]');

    expect(frame).toBeTruthy();
    const styles = readFileSync(resolve(process.cwd(), 'app/globals.css'), 'utf8');
    expect(styles).toMatch(/\[data-slot='admin-data-table-frame'\]\s*\{\s*border: [^;]+;\s*border-radius: [^;]+;\s*background: var\(--card\);/);
    expect(table.querySelector('thead')?.className).toContain('bg-muted');
  });

  it('applies responsive priority and action alignment to feature-owned columns', () => {
    const columns = [
      { id: 'name', label: '实例名称', priority: 'primary' as const },
      { id: 'image', label: '镜像', priority: 'secondary' as const },
      { id: 'updatedAt', label: '更新时间', priority: 'tertiary' as const },
      { id: 'detail', label: '详情', priority: 'detail' as const },
      { id: 'actions', label: '操作', priority: 'primary' as const, align: 'right' as const },
    ];

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            {tableColumns.map((column) => (
              <AdminDataTableCell column={column} key={column.id}>
                {column.id}
              </AdminDataTableCell>
            ))}
          </TableRow>
        )}
      </AdminDataTable>,
    );

    expect(screen.getByRole('columnheader', { name: '镜像' }).dataset.columnPriority).toBe('secondary');
    expect(screen.getByRole('columnheader', { name: '更新时间' }).dataset.columnPriority).toBe('tertiary');
    expect(screen.getByRole('columnheader', { name: '详情' }).dataset.columnPriority).toBe('detail');
    expect(screen.getByRole('columnheader', { name: '操作' }).className).toContain('text-right');
    expect(screen.getByRole('columnheader', { name: '实例名称' }).className).toContain('overflow-hidden');
    expect(screen.getByRole('columnheader', { name: '实例名称' }).className).toContain('whitespace-normal');
    const tableColumns = screen.getByRole('table', { name: '实例列表' }).querySelectorAll('col');
    expect(Array.from(tableColumns, column => column.dataset.columnPriority)).toEqual(columns.map(column => column.priority));
  });

  it('applies feature-owned column widths through the shared colgroup', () => {
    const columns = [
      { id: 'name', label: '实例名称', priority: 'primary' as const, width: '28%' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '12rem' },
    ];

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>alpha</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[1]}>查看详情</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const table = screen.getByRole('table', { name: '实例列表' });
    const tableColumns = table.querySelectorAll('col');

    expect(table.className).toContain('table-fixed');
    expect(tableColumns[0].getAttribute('style') ?? '').toContain('width: 28%');
    expect(tableColumns[1].getAttribute('style') ?? '').toContain('width: 12rem');
  });

  it('preserves proportional percentage widths in rangeDirectory tables while keeping rem min-widths for breakpoints', () => {
    const columns = [
      { id: 'template', label: '拓扑名称', priority: 'primary' as const, width: '22%', minWidth: '10rem' },
      { id: 'description', label: '拓扑描述', priority: 'detail' as const, width: '64%', minWidth: '12rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '14%', minWidth: '9.5rem' },
    ];

    render(
      <AdminDataTable rangeDirectory columns={columns} label="比例拓扑列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>企业靶场</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[1]}>描述内容</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[2]}>操作</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const table = screen.getByRole('table', { name: '比例拓扑列表' });
    const frame = table.closest('[data-slot="admin-data-table-frame"]') as HTMLElement;
    const cols = Array.from(table.querySelectorAll('col'));

    expect(cols.map((col) => col.style.width)).toEqual(['22%', '64%', '14%']);
    expect(cols.every((col) => col.dataset.proportional === 'true')).toBe(true);
    expect(frame.style.getPropertyValue('--admin-table-min-primary')).toContain('10rem');
    expect(frame.style.getPropertyValue('--admin-table-min-primary')).toContain('9.5rem');
    expect(frame.style.getPropertyValue('--admin-table-min-detail')).toContain('12rem');
  });

  it('switches degraded proportional tables to auto primary width and minWidth action floor on narrow viewports', () => {
    const columns = [
      { id: 'template', label: '拓扑名称', priority: 'primary' as const, width: '22%', minWidth: '10rem' },
      { id: 'description', label: '拓扑描述', priority: 'detail' as const, width: '64%', minWidth: '12rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '14%', minWidth: '9.5rem' },
    ];

    render(
      <div className="admin-table-scroll">
        <AdminDataTable rangeDirectory columns={columns} label="窄屏降级列表">
          {(tableColumns) => (
            <TableRow>
              <AdminDataTableCell column={tableColumns[0]}>企业靶场</AdminDataTableCell>
              <AdminDataTableCell column={tableColumns[1]}>描述内容</AdminDataTableCell>
              <AdminDataTableCell column={tableColumns[2]}>操作</AdminDataTableCell>
            </TableRow>
          )}
        </AdminDataTable>
      </div>,
    );

    const table = screen.getByRole('table', { name: '窄屏降级列表' });
    const frame = table.closest<HTMLElement>('[data-slot="admin-data-table-frame"]')!;
    const viewport = frame.parentElement!;

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 360 });
    act(() => ResizeObserverMock.notify(viewport));

    expect(frame.dataset.columnLevel).toBe('primary');
    const cols = Array.from(table.querySelectorAll('col'));
    expect(cols[0]?.style.width).toBe('auto');
    expect(cols[2]?.style.width).toBe('9.5rem');
    expect(cols[2]?.dataset.proportional).toBeUndefined();

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 1200 });
    act(() => ResizeObserverMock.notify(viewport));

    expect(frame.dataset.columnLevel).toBe('detail');
    expect(cols.map((col) => col.style.width)).toEqual(['22%', '64%', '14%']);
    expect(cols.every((col) => col.dataset.proportional === 'true')).toBe(true);
  });

  it('uses the outer scrollport even when the table is wider than the available space', () => {
    const columns = (['primary', 'secondary', 'tertiary', 'detail'] as const).map(priority => ({ id: priority, priority, label: priority }));
    render(<div className="admin-table-scroll">
      <AdminDataTable label="窄表" columns={columns}>{(all, visible) =>
        <TableRow><AdminDataTableCell column={all[0]}>{visible.map(column => column.id).join('/')}</AdminDataTableCell></TableRow>
      }</AdminDataTable>
    </div>);
    const frame = screen.getByRole('table').closest<HTMLElement>('[data-slot="admin-data-table-frame"]')!;
    const viewport = frame.parentElement!;
    Object.defineProperty(frame, 'clientWidth', { value: 1540 });
    for (const [width, level, labels] of [
      [960, 'detail', 'primary/secondary/tertiary/detail'],
      [895, 'tertiary', 'primary/secondary/tertiary'],
      [671, 'secondary', 'primary/secondary'],
      [340, 'primary', 'primary'],
      [0, 'primary', 'primary'],
      [896, 'detail', 'primary/secondary/tertiary/detail'],
    ] as const) {
      Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: width });
      act(() => ResizeObserverMock.notify(viewport));
      expect(frame.dataset.columnLevel).toBe(level);
      expect(screen.getByRole('cell').textContent).toBe(labels);
    }
  });

  it('shows detail columns whenever actual scaled column widths fit inside 1440px desktop containers and enforces readability floors', () => {
    const columns = [
      { id: 'name', label: '名称', priority: 'primary' as const, width: 'auto', minWidth: '11.5rem' },
      { id: 'status', label: '状态', priority: 'primary' as const, width: '6.5rem' },
      { id: 'timeRange', label: '起止时间', priority: 'secondary' as const, width: '11rem' },
      { id: 'dnatPublicIp', label: '公网 IP', priority: 'secondary' as const, width: '9rem' },
      { id: 'template', label: '所属靶场', priority: 'tertiary' as const, width: 'auto', minWidth: '8rem' },
      { id: 'duration', label: '持续时长', priority: 'detail' as const, width: '7.5rem' },
      { id: 'createdBy', label: '创建人', priority: 'detail' as const, width: '6.5rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, minWidth: '9rem' },
    ];
    document.documentElement.dataset.platformTheme = 'cel';
    render(<div className="admin-table-scroll">
      <AdminDataTable rangeDirectory label="历史列表" columns={columns}>{(all, visible) =>
        <TableRow><AdminDataTableCell column={all[0]}>{String(visible.length)}</AdminDataTableCell></TableRow>
      }</AdminDataTable>
    </div>);
    const frame = screen.getByRole('table').closest<HTMLElement>('[data-slot="admin-data-table-frame"]')!;
    const viewport = frame.parentElement!;
    const detailMin = frame.style.getPropertyValue('--admin-table-min-detail');
    expect(detailMin).toContain('min(11.5rem, max(10rem');
    expect(detailMin).toContain('max(11rem');
    expect(detailMin).toContain('max(8.75rem');
    expect(detailMin).toContain('max(7.5rem');
    expect(detailMin).toContain('max(6.25rem');

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 1159 });
    act(() => ResizeObserverMock.notify(viewport));
    expect(frame.dataset.columnLevel).toBe('detail');
    expect(screen.getByRole('cell').textContent).toBe('8');

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 999 });
    act(() => ResizeObserverMock.notify(viewport));
    expect(frame.dataset.columnLevel).toBe('tertiary');
    expect(screen.getByRole('cell').textContent).toBe('6');

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 1043 });
    act(() => {
      document.documentElement.dataset.platformTheme = 'data-dense';
      ResizeObserverMock.notify(viewport);
    });
    expect(frame.dataset.columnLevel).toBe('detail');
    expect(screen.getByRole('cell').textContent).toBe('8');
    delete document.documentElement.dataset.platformTheme;
  });

  it('reserves readable space only for columns visible at each breakpoint', () => {
    const columns = [
      { id: 'name', label: '名称', priority: 'primary' as const, minWidth: '18rem' },
      { id: 'creator', label: '创建人', priority: 'secondary' as const, width: '7rem' },
      { id: 'created', label: '创建时间', priority: 'detail' as const, width: '10.5rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '12rem' },
    ];
    render(<AdminDataTable columns={columns} label="列宽验证">{() => null}</AdminDataTable>);
    const frame = screen.getByRole('table').closest('[data-slot="admin-data-table-frame"]') as HTMLElement;
    expect(frame.style.getPropertyValue('--admin-table-min-primary')).toBe('calc(18rem + 12rem)');
    expect(frame.style.getPropertyValue('--admin-table-min-secondary')).toBe('calc(18rem + 7rem + 12rem)');
    expect(frame.style.getPropertyValue('--admin-table-min-tertiary')).toBe('calc(18rem + 7rem + 12rem)');
    expect(frame.style.getPropertyValue('--admin-table-min-detail')).toBe('calc(18rem + 7rem + 10.5rem + 12rem)');
  });

  it('remeasures truncated text when a value changes without resizing its column', async () => {
    const columns = [{ id: 'name', label: '名称', priority: 'primary' as const }];
    const view = (name: string) => <AdminDataTable columns={columns} label="名称列表">{cols => <TableRow><AdminDataTableCell column={cols[0]}>{name}</AdminDataTableCell></TableRow>}</AdminDataTable>;
    const { rerender } = render(view('admin'));
    const value = screen.getByText('admin');
    Object.defineProperties(value, { clientWidth: { configurable: true, value: 80 }, scrollWidth: { configurable: true, value: 320 } });
    rerender(view('这是更新后的完整长名称'));
    fireEvent.pointerMove(screen.getByText('这是更新后的完整长名称'));
    expect((await screen.findByRole('tooltip')).textContent).toContain('这是更新后的完整长名称');
  });

  it('applies the shared column contract to feature-owned body cells', () => {
    const columns = [
      { id: 'name', label: '实例名称', priority: 'primary' as const },
      { id: 'image', label: '镜像', priority: 'secondary' as const },
      { id: 'detail', label: '详情', priority: 'detail' as const },
      { id: 'actions', label: '操作', priority: 'primary' as const, align: 'right' as const },
    ];

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>alpha</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[1]}>Ubuntu</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[2]}>详情</AdminDataTableCell>
            <AdminDataTableCell column={tableColumns[3]}>更多操作</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    expect(screen.getByRole('cell', { name: 'Ubuntu' }).dataset.columnPriority).toBe('secondary');
    expect(screen.getByRole('cell', { name: '详情' }).dataset.columnPriority).toBe('detail');
    expect(screen.getByRole('cell', { name: '更多操作' }).className).toContain('text-right');
  });

  it('shows the clipped account name when its original button receives keyboard focus', async () => {
    const username = '联合班级综合训练第二阶段验收账号';
    const open = vi.fn();
    render(
      <AdminDataTable columns={instanceColumns} label="平台用户">
        {columns => <TableRow><AdminDataTableCell column={columns[0]}>
          <AdminDataTableText asChild><button onClick={open}>{username}</button></AdminDataTableText>
        </AdminDataTableCell></TableRow>}
      </AdminDataTable>,
    );
    const button = screen.getByRole('button', { name: username });
    Object.defineProperties(button, { clientWidth: { value: 80 }, scrollWidth: { value: 320 } });
    act(() => ResizeObserverMock.notify(button));
    act(() => button.focus());
    expect((await screen.findByRole('tooltip')).textContent).toContain(username);
    expect(screen.getAllByRole('button', { name: username })).toEqual([button]);
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
  });

  it('does not show a tooltip when a fixed-column value fits in full', async () => {
    vi.useFakeTimers();

    const columns = [{ id: 'creator', label: '创建人', priority: 'primary' as const }];

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>admin</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const value = screen.getByText('admin');

    Object.defineProperties(value, {
      clientWidth: { configurable: true, value: 80 },
      scrollWidth: { configurable: true, value: 80 },
    });
    act(() => ResizeObserverMock.notify(value));

    fireEvent.pointerMove(value);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('truncates long values in fixed columns and reveals the full value with the shared tooltip', async () => {
    const columns = [{ id: 'name', label: '实例名称', priority: 'primary' as const }];
    const longName = 'Ubuntu-综合场景-四层拓扑-2026-07-27-实例名称非常非常长';

    render(
      <AdminDataTable columns={columns} label="实例列表">
        {(tableColumns) => (
          <TableRow>
            <AdminDataTableCell column={tableColumns[0]}>{longName}</AdminDataTableCell>
          </TableRow>
        )}
      </AdminDataTable>,
    );

    const value = screen.getByText(longName);

    expect(value.tagName).toBe('SPAN');
    expect(value.className).toContain('min-w-0');
    expect(value.className).toContain('truncate');

    Object.defineProperties(value, {
      clientWidth: { configurable: true, value: 80 },
      scrollWidth: { configurable: true, value: 320 },
    });
    act(() => ResizeObserverMock.notify(value));

    fireEvent.pointerMove(screen.getByText(longName));

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain(longName);
    expect(tooltip.className).toContain('bg-sky-50');
  });

  it('derives an in-table state colspan from its feature columns', () => {
    const onRetry = vi.fn();

    render(
      <AdminDataTable columns={instanceColumns} label="实例列表">
        {(columns) => (
          <AdminDataTableState
            columns={columns}
            description="暂时无法读取实例。"
            onRetry={onRetry}
            title="加载实例失败"
            variant="error"
          />
        )}
      </AdminDataTable>,
    );

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('cell').getAttribute('colspan')).toBe(String(instanceColumns.length));
  });

  it('spans only rendered headers when a breakpoint hides or restores a field in an empty table', () => {
    render(<AdminDataTable columns={instanceColumns} label="实例历史">{columns =>
      <AdminDataTableState columns={columns} variant="empty" title="暂无实例历史" description="" />
    }</AdminDataTable>);
    const frame = screen.getByRole('table').closest('[data-slot="admin-data-table-frame"]')!;
    for (const [width, span] of [[896, 4], [895, 3], [920, 4]]) {
      Object.defineProperty(frame, 'clientWidth', { configurable: true, value: width });
      act(() => ResizeObserverMock.notify(frame));
      expect(screen.getByRole('cell').getAttribute('colspan')).toBe(String(span));
    }
  });

  it('short-circuits redundant ResizeObserver ticks when viewport width and theme are unchanged', () => {
    render(<div className="admin-table-scroll">
      <AdminDataTable columns={instanceColumns} label="列宽短路">{columns =>
        <TableRow><AdminDataTableCell column={columns[0]}>alpha</AdminDataTableCell></TableRow>
      }</AdminDataTable>
    </div>);
    const frame = screen.getByRole('table').closest<HTMLElement>('[data-slot="admin-data-table-frame"]')!;
    const viewport = frame.parentElement!;
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 960 });
    act(() => ResizeObserverMock.notify(viewport));

    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    act(() => {
      ResizeObserverMock.notify(viewport);
      ResizeObserverMock.notify(viewport);
      ResizeObserverMock.notify(viewport);
    });
    expect(getComputedStyleSpy).not.toHaveBeenCalled();

    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 640 });
    act(() => ResizeObserverMock.notify(viewport));
    expect(getComputedStyleSpy).toHaveBeenCalled();
    getComputedStyleSpy.mockRestore();
  });

  it('remeasures AdminDataTableText after hidden width=0 cycles and theme changes at the same width', async () => {
    const columns = [{ id: 'name', label: '名称', priority: 'primary' as const }];
    const valueText = '受缓存隐藏和主题切换影响的单元格文本';
    document.documentElement.dataset.platformTheme = 'cel';
    render(
      <AdminDataTable columns={columns} label="主题与隐藏重测">
        {cols => <TableRow><AdminDataTableCell column={cols[0]}>{valueText}</AdminDataTableCell></TableRow>}
      </AdminDataTable>,
    );

    const span = screen.getByText(valueText);
    let clientWidth = 100;
    let scrollWidth = 100;
    Object.defineProperties(span, {
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });
    act(() => ResizeObserverMock.notify(span));

    // Simulate AdminPageCache hiding the table (width becomes 0) and then re-showing at the same width=100 while clipped.
    clientWidth = 0;
    act(() => ResizeObserverMock.notify(span));
    clientWidth = 100;
    scrollWidth = 240;
    act(() => ResizeObserverMock.notify(span));

    fireEvent.pointerMove(screen.getByText(valueText));
    expect((await screen.findByRole('tooltip')).textContent).toContain(valueText);

    // Switch theme while keeping clientWidth identical (e.g., column hits readability floor), now unclipped.
    const activeSpan = document.querySelector<HTMLElement>('[data-slot="admin-data-table-text"]')!;
    Object.defineProperties(activeSpan, {
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
    });
    scrollWidth = 100;
    await act(async () => {
      document.documentElement.dataset.platformTheme = 'data-dense';
      await Promise.resolve();
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    delete document.documentElement.dataset.platformTheme;
  });

  it('skips selection column and promotes the primary label column to auto on narrow proportional degradation', () => {
    const columns = [
      { id: 'selection', label: '选择', priority: 'primary' as const, width: '4%', minWidth: '2.75rem' },
      { id: 'name', label: '用户名', priority: 'primary' as const, width: '28%', minWidth: '9rem' },
      { id: 'roles', label: '角色', priority: 'secondary' as const, width: '42%', minWidth: '11rem' },
      { id: 'status', label: '状态', priority: 'secondary' as const, width: '13%', minWidth: '7rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '13%', minWidth: '7.5rem' },
    ];
    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    try {
      render(<AdminDataTable columns={columns} label="平台用户列表">{() => null}</AdminDataTable>);
      const table = screen.getByRole('table', { name: '平台用户列表' });
      const cols = Array.from(table.querySelectorAll('col')).map((col) => ({
        id: col.getAttribute('data-dense-column'),
        width: col.style.width,
      }));
      expect(cols).toEqual([
        { id: 'selection', width: '2.75rem' },
        { id: 'name', width: 'auto' },
        { id: 'roles', width: '11rem' },
        { id: 'status', width: '7rem' },
        { id: 'actions', width: '7.5rem' },
      ]);
    } finally {
      widthSpy.mockRestore();
    }
  });
});
