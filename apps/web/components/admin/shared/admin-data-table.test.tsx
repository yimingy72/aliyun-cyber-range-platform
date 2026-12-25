import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TableRow } from '@/components/ui/table';
import { InstanceListRow } from '@/components/admin/instance-list-row';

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

  it('keeps all business columns visible at shrunk desktop/tablet widths (>= 640px) and normalizes percent widths to 100%', () => {
    const wideColumns = [
      { id: 'name', label: '实例 / 批次', priority: 'primary' as const, width: '16%', minWidth: '10rem' },
      { id: 'type', label: '类型', priority: 'detail' as const, width: '6%', minWidth: '4rem' },
      { id: 'image', label: '镜像 / 规格', priority: 'tertiary' as const, width: '18%', minWidth: '12rem' },
      { id: 'public-ip', label: '公网 IP', priority: 'secondary' as const, width: '16%', minWidth: '10rem' },
      { id: 'created-by', label: '创建人', priority: 'detail' as const, width: '8%', minWidth: '5rem' },
      { id: 'status', label: '状态', priority: 'primary' as const, width: '12%', minWidth: '7rem' },
      // Intentionally omit 24% actions column to verify automatic 100% normalization.
    ];

    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(820);
    try {
      const { container } = render(
        <AdminDataTable columns={wideColumns} label="实例列表" rangeDirectory>
          {(columns, visibleColumns) => (
            <TableRow>
              {visibleColumns.map(column => (
                <AdminDataTableCell key={column.id} column={column}>{column.label}</AdminDataTableCell>
              ))}
            </TableRow>
          )}
        </AdminDataTable>,
      );

      const frame = container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]');
      expect(frame?.dataset.columnLevel).toBe('detail');
      const cols = Array.from(container.querySelectorAll<HTMLTableColElement>('colgroup col'));
      expect(cols).toHaveLength(wideColumns.length);
      const totalPercent = cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0);
      expect(totalPercent).toBeCloseTo(100, 2);
    } finally {
      widthSpy.mockRestore();
    }
  });

  it('normalizes remaining visible percent columns to 100% on very narrow mobile screens (< 640px) and blocks dual-expand on batch rows', () => {
    const mobileColumns = [
      { id: 'name', label: '实例 / 批次', priority: 'primary' as const, width: '25%', minWidth: '10rem' },
      { id: 'type', label: '类型', priority: 'detail' as const, width: '15%', minWidth: '6rem' },
      { id: 'created-by', label: '创建人', priority: 'detail' as const, width: '20%', minWidth: '8rem' },
      { id: 'status', label: '状态', priority: 'primary' as const, width: '20%', minWidth: '8rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '20%', minWidth: '8rem' },
    ];

    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    try {
      const { container } = render(
        <AdminDataTable columns={mobileColumns} label="移动端表格">
          {(columns, visibleColumns) => (
            <InstanceListRow
              columns={columns}
              visibleColumns={visibleColumns}
              name="test"
              data-row-kind="container"
              fields={{
                name: 'test',
                type: '容器',
                'created-by': 'admin',
                status: '运行中',
                actions: '操作',
              }}
            />
          )}
        </AdminDataTable>,
      );

      const frame = container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]');
      expect(frame?.dataset.columnLevel).toBe('primary');
      const cols = Array.from(container.querySelectorAll<HTMLTableColElement>('colgroup col'));
      expect(cols).toHaveLength(3);
      const totalPercent = cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0);
      expect(totalPercent).toBeCloseTo(100, 2);
      expect(container.querySelector('[data-instance-details]')).toBeNull();
      expect(container.querySelector('tr[data-row-kind="details"]')).toBeNull();
    } finally {
      widthSpy.mockRestore();
    }
  });

  it('never collapses columns when disableColumnCollapse is enabled even at narrow width', () => {
    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    try {
      const { container } = render(
        <AdminDataTable columns={instanceColumns} disableColumnCollapse label="批次实例列表">
          {(columns, visibleColumns) => (
            <TableRow>
              {visibleColumns.map(column => (
                <AdminDataTableCell key={column.id} column={column}>{column.label}</AdminDataTableCell>
              ))}
            </TableRow>
          )}
        </AdminDataTable>,
      );

      const frame = container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]');
      expect(frame?.dataset.columnLevel).toBe('detail');
      expect(container.querySelectorAll('tbody td')).toHaveLength(instanceColumns.length);
    } finally {
      widthSpy.mockRestore();
    }
  });

  it('sets data-horizontal-overflow when scrollWidth exceeds clientWidth and scales rangeDirectory non-action columns with --range-column-scale', () => {
    const columns = [
      { id: 'name', label: '实例 / 批次', priority: 'primary' as const, width: '40%', minWidth: '8.75rem' },
      { id: 'expires-at', label: '到期时间', priority: 'secondary' as const, width: '35%', minWidth: '7.5rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '25%', minWidth: '9.75rem' },
    ];
    const clientSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
    try {
      const { container } = render(
        <AdminDataTable columns={columns} disableColumnCollapse label="缩放与吸顶测试" rangeDirectory>
          {(tableColumns, visibleColumns) => (
            <TableRow>
              {visibleColumns.map(column => (
                <AdminDataTableCell key={column.id} column={column}>{column.label}</AdminDataTableCell>
              ))}
            </TableRow>
          )}
        </AdminDataTable>,
      );

      const frame = container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]');
      expect(frame?.dataset.horizontalOverflow).toBe('true');
      const minDetail = frame?.style.getPropertyValue('--admin-table-min-detail') ?? '';
      expect(minDetail).toContain('calc(8.75rem * var(--range-column-scale, 1))');
      expect(minDetail).toContain('calc(7.5rem * var(--range-column-scale, 1))');
      expect(minDetail).toContain('9.75rem');
      expect(minDetail).not.toContain('max(10rem');
      expect(minDetail).not.toContain('max(9.75rem');
    } finally {
      clientSpy.mockRestore();
      scrollSpy.mockRestore();
    }
  });
});
