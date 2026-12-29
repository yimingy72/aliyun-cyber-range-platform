import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TableRow } from '@/components/ui/table';
import { InstanceListRow } from '@/components/admin/instance-list-row';
import { AdminDataTable, AdminDataTableCell, AdminDataTableRevalidationNotice, AdminDataTableState, AdminDataTableText } from './admin-data-table';

class ResizeObserverMock {
  private static readonly observers = new Set<ResizeObserverMock>();
  private readonly elements = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) { ResizeObserverMock.observers.add(this); }
  disconnect() { ResizeObserverMock.observers.delete(this); }
  observe(element: Element) { this.elements.add(element); }
  unobserve(element: Element) { this.elements.delete(element); }
  static notify(element: Element) {
    for (const o of ResizeObserverMock.observers) {
      if (o.elements.has(element)) o.callback([{ target: element } as ResizeObserverEntry], o as unknown as ResizeObserver);
    }
  }
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock);
afterEach(() => { cleanup(); vi.useRealTimers(); });

const instanceColumns = [
  { id: 'name', label: '实例名称', priority: 'primary' as const },
  { id: 'image', label: '镜像', priority: 'secondary' as const },
  { id: 'status', label: '状态', priority: 'primary' as const },
  { id: 'actions', label: '操作', priority: 'primary' as const, align: 'right' as const },
];

describe('AdminDataTable', () => {
  it('renders empty/error states with derived colspan, refreshing busy state, and revalidation retry notice', () => {
    const retry = vi.fn();
    const view = render(
      <AdminDataTable columns={instanceColumns} label="实例列表">
        {(columns) => <AdminDataTableState columns={columns} description="暂时无法读取" onRetry={retry} title="加载失败" variant="error" />}
      </AdminDataTable>,
    );
    expect(screen.getByRole('cell').getAttribute('colspan')).toBe(String(instanceColumns.length));
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(retry).toHaveBeenCalledTimes(1);

    view.rerender(
      <AdminDataTable columns={[instanceColumns[0]!]} isRefreshing label="实例列表">
        {(cols) => (
          <>
            <AdminDataTableRevalidationNotice columns={cols} description="刷新失败" onRetry={retry} />
            <TableRow><AdminDataTableCell column={cols[0]!}>alpha</AdminDataTableCell></TableRow>
          </>
        )}
      </AdminDataTable>,
    );
    expect(screen.getByRole('table', { name: '实例列表' }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('正在显示上次成功加载的数据。');
    expect(screen.getByText('alpha')).toBeTruthy();
  });

  it('shows tooltip on clipped text focus and preserves button click', async () => {
    const username = '联合班级综合训练第二阶段验收账号';
    const open = vi.fn();
    render(
      <AdminDataTable columns={instanceColumns} label="平台用户">
        {(cols) => <TableRow><AdminDataTableCell column={cols[0]!}><AdminDataTableText asChild><button onClick={open}>{username}</button></AdminDataTableText></AdminDataTableCell></TableRow>}
      </AdminDataTable>,
    );
    const btn = screen.getByRole('button', { name: username });
    Object.defineProperties(btn, { clientWidth: { value: 80 }, scrollWidth: { value: 320 } });
    act(() => ResizeObserverMock.notify(btn));
    act(() => btn.focus());
    expect((await screen.findByRole('tooltip')).textContent).toContain(username);
    fireEvent.click(btn);
    expect(open).toHaveBeenCalledOnce();
  });

  it('normalizes visible percentage columns on desktop (>=640px) and mobile (<420px), and respects disableColumnCollapse & overflow', () => {
    const cols = [
      { id: 'name', label: '实例', priority: 'primary' as const, width: '25%', minWidth: '10rem' },
      { id: 'type', label: '类型', priority: 'detail' as const, width: '15%', minWidth: '6rem' },
      { id: 'status', label: '状态', priority: 'primary' as const, width: '20%', minWidth: '8rem' },
      { id: 'actions', label: '操作', priority: 'primary' as const, width: '20%', minWidth: '9.75rem' },
    ];
    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(820);
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
    try {
      const view = render(
        <AdminDataTable columns={cols} label="列表" rangeDirectory>
          {(_c, visible) => <TableRow>{visible.map(c => <AdminDataTableCell key={c.id} column={c}>{c.label}</AdminDataTableCell>)}</TableRow>}
        </AdminDataTable>,
      );
      const frame = view.container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]')!;
      expect(frame.dataset.columnLevel).toBe('detail');
      expect(frame.dataset.horizontalOverflow).toBe('true');
      expect(frame.style.getPropertyValue('--admin-table-min-detail')).toContain('calc(10rem * var(--range-column-scale, 1))');
      expect(Array.from(view.container.querySelectorAll<HTMLTableColElement>('colgroup col')).reduce((s, c) => s + parseFloat(c.style.width), 0)).toBeCloseTo(100, 2);

      cleanup();
      widthSpy.mockReturnValue(360);
      const mobileView = render(
        <AdminDataTable columns={cols} label="移动端">
          {(all, visible) => <InstanceListRow columns={all} visibleColumns={visible} name="test" data-row-kind="container" fields={{ name: 'test', type: '容器', status: '运行中', actions: '操作' }} />}
        </AdminDataTable>,
      );
      expect(mobileView.container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]')?.dataset.columnLevel).toBe('primary');
      expect(mobileView.container.querySelectorAll('colgroup col')).toHaveLength(3);
      expect(mobileView.container.querySelector('[data-instance-details]')).toBeNull();

      cleanup();
      const fixedView = render(
        <AdminDataTable columns={cols} disableColumnCollapse label="禁止折叠">
          {(_c, visible) => <TableRow>{visible.map(c => <AdminDataTableCell key={c.id} column={c}>{c.label}</AdminDataTableCell>)}</TableRow>}
        </AdminDataTable>,
      );
      expect(fixedView.container.querySelector<HTMLElement>('[data-slot="admin-data-table-frame"]')?.dataset.columnLevel).toBe('detail');
      expect(fixedView.container.querySelectorAll('tbody td')).toHaveLength(4);
    } finally {
      widthSpy.mockRestore();
      scrollSpy.mockRestore();
    }
  });
});
