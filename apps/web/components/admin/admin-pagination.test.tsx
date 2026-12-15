import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminPaginationControls, buildVisiblePages, FixedPagePagination, getPagination } from './admin-pagination';
import { AdminPaginatedList } from './shared/admin-paginated-list';

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });

afterEach(cleanup);
const props = (page = 2, total = 101) => ({
  label: '测试分页', pageSize: 20 as const, pagination: getPagination(total, page, 20),
  onPageSizeChange: vi.fn(), onPageSelect: vi.fn(),
});
describe('admin pagination boundaries', () => {
  it('clamps the selected page and keeps the slice and displayed range consistent', () => {
    expect(getPagination(101, 99, 20)).toEqual({ totalItems: 101, page: 6, totalPages: 6,
      startIndex: 100, endIndex: 120, itemStart: 101, itemEnd: 101 });
    expect(getPagination(-5, NaN, 0)).toMatchObject({ totalItems: 0, page: 1, totalPages: 1, itemStart: 0, itemEnd: 0 });
    expect(getPagination(21, 1.9, 20)).toMatchObject({ page: 1, itemStart: 1, itemEnd: 20 });
  });
  it('shows small ranges in full and uses stable boundary windows for long ranges', () => {
    expect(buildVisiblePages(6, 1)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(buildVisiblePages(10, 1)).toEqual([1, 2, 3, 4, 5, 'ellipsis-right', 10]);
    expect(buildVisiblePages(10, 5)).toEqual([1, 'ellipsis-left', 4, 5, 6, 'ellipsis-right', 10]);
    expect(buildVisiblePages(10, 10)).toEqual([1, 'ellipsis-left', 6, 7, 8, 9, 10]);
    for (const count of [1, 2, 7, 8, 10, 100]) for (let page = 1; page <= count; page++) {
      const numbers = buildVisiblePages(count, page).filter((value): value is number => typeof value === 'number');
      expect(numbers).toContain(page);
      expect(numbers[0]).toBe(1);
      expect(numbers.at(-1)).toBe(count);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    }
  });
});
describe('framework pagination integration', () => {
  it('waits for the first result before exposing the saved page size or page links', () => {
    const options = { ...props(), pageSize: 100, pagination: getPagination(0, 1, 100) };
    const view = render(<AdminPaginationControls {...options} isTotalKnown={false} isPending />);
    expect(view.container.firstChild).toBeNull();
    view.rerender(<AdminPaginationControls {...options} pagination={getPagination(107, 1, 100)} />);
    expect(screen.getByText('100 条/页')).toBeTruthy();
    expect(screen.getByRole('link', { name: '下一页' })).toBeTruthy();
    view.rerender(<AdminPaginationControls {...options} isTotalKnown={false} />);
    expect(screen.getByText('总数暂不可用')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByText(/共 0 条/)).toBeNull();
  });
  it('does not expand a single page into a full pager during a refresh', () => {
    const options = props(1, 3);
    const view = render(<AdminPaginationControls {...options} isPending />);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('group', { name: options.label }).getAttribute('aria-busy')).toBe('true');
    view.rerender(<AdminPaginationControls {...props()} isPending />);
    expect(screen.getByRole('link', { name: '第 2 页' }).getAttribute('aria-current')).toBe('page');
  });
  it.each([0, 3, 20])('shows only a count when all %i rows fit at every page size', (total) => {
    const p = props(1, total);
    const view = render(<AdminPaginationControls {...p} />);
    expect(screen.getByText(new RegExp(`共 ${total} 条`))).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('combobox', { name: '每页条数' })).toBeNull();
    view.rerender(<AdminPaginationControls {...p} onPageSizeChange={undefined} />);
    expect(screen.queryByText('每页 20 条')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
  it('keeps the selector when 35 rows fit on one page of 50 but could be split', () => {
    const p = props(1, 35);
    render(<AdminPaginationControls {...p} pageSize={50} pagination={getPagination(35, 1, 50)} />);
    expect(screen.getByText('共 35 条')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    fireEvent.keyDown(screen.getByRole('combobox', { name: '每页条数' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: '20 条' }));
    expect(p.onPageSizeChange).toHaveBeenCalledWith(20);
  });
  it('uses shadcn navigation and current-page semantics and forwards normalized actions', () => {
    const p = props(); render(<AdminPaginationControls {...p} />);
    expect(screen.getByRole('navigation', { name: '测试分页导航' }).getAttribute('data-slot')).toBe('pagination');
    expect(screen.getByRole('link', { name: '第 2 页' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('link', { name: '上一页' }));
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    fireEvent.click(screen.getByRole('link', { name: '第 6 页' }));
    expect(p.onPageSelect.mock.calls.map(([page]) => page)).toEqual([1, 3, 6]);
    fireEvent.keyDown(screen.getByRole('combobox', { name: '每页条数' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: '100 条' }));
    expect(p.onPageSizeChange).toHaveBeenCalledWith(100);
    expect(screen.getByText('21–40 条，共 101 条')).toBeTruthy();
  });
  it('never sends a previous/next or current-page action outside the valid range', () => {
    const p = props(1); const view = render(<AdminPaginationControls {...p} />);
    const previous = screen.getByRole('link', { name: '上一页' });
    expect(previous.getAttribute('aria-disabled')).toBe('true');
    expect(previous.tabIndex).toBe(-1);
    fireEvent.click(previous); fireEvent.click(screen.getByRole('link', { name: '第 1 页' }));
    expect(p.onPageSelect).not.toHaveBeenCalled();
    view.rerender(<AdminPaginationControls {...p} pagination={getPagination(101, 6, 20)} />);
    fireEvent.click(screen.getByRole('link', { name: '下一页' }));
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('aria-disabled')).toBe('true');
    expect(p.onPageSelect).not.toHaveBeenCalled();
  });
  it.each([['99', 6], ['0', 1], ['-3', 1], ['3', 3]])('normalizes jump %s before any client or server callback', (input, expected) => {
    const p = props();
    const { container } = render(<form><AdminPaginationControls {...p} /></form>);
    const field = screen.getByRole('spinbutton', { name: '跳转到页码' });
    expect(container.querySelectorAll('form')).toHaveLength(1);
    fireEvent.change(field, { target: { value: input } });
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
    expect(p.onPageSelect).toHaveBeenCalledWith(expected);
    expect((field as HTMLInputElement).value).toBe(String(expected));
  });
  it.each(['', '1.5'])('does not treat invalid jump %s as a valid page', input => {
    const p = props(); render(<AdminPaginationControls {...p} />);
    const field = screen.getByRole('spinbutton', { name: '跳转到页码' });
    fireEvent.change(field, { target: { value: input } }); fireEvent.click(screen.getByRole('button', { name: '跳转' }));
    expect(p.onPageSelect).not.toHaveBeenCalled();
    expect((field as HTMLInputElement).value).toBe('2');
  });
  it('preserves a typed destination on unrelated rerenders and resets it on actual page change', () => {
    const p = props(); const view = render(<AdminPaginationControls {...p} />);
    const field = screen.getByRole('spinbutton', { name: '跳转到页码' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '6' } });
    view.rerender(<AdminPaginationControls {...p} />); expect(field.value).toBe('6');
    view.rerender(<AdminPaginationControls {...p} pagination={getPagination(101, 3, 20)} />); expect(field.value).toBe('3');
  });
  it('returns the actual list scroll owner to the top after changing pages', () => {
    function Harness() {
      const [page, setPage] = useState(1);
      return <AdminPaginatedList footer={<AdminPaginationControls {...props(page)} onPageSelect={setPage} />}>rows</AdminPaginatedList>;
    }
    render(<Harness />);
    const body = screen.getByRole('region', { name: '列表内容，可滚动' }); body.scrollTop = 200;
    fireEvent.click(screen.getByRole('link', { name: '下一页' })); expect(body.scrollTop).toBe(0);
  });
  it('recovers a fixed-size list that shrinks below the requested page after the total arrives', () => {
    const options = { label: '导入结果分页', page: 3, pageSize: 25, onPageSelect: vi.fn() };
    const view = render(<FixedPagePagination {...options} isPending />);
    expect(view.container.firstChild).toBeNull();
    expect(options.onPageSelect).not.toHaveBeenCalled();
    view.rerender(<FixedPagePagination {...options} total={14} />);
    expect(options.onPageSelect).toHaveBeenCalledWith(1);
    expect(screen.getByText('共 14 条')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
  it('renders a compact footer with total count and page buttons only when compact is enabled', () => {
    const onPageSelect = vi.fn();
    const view = render(<AdminPaginationControls compact label="拓扑分页" pageSize={10} pagination={getPagination(0, 1, 10)} isTotalKnown={false} isPending onPageSelect={onPageSelect} />);
    expect(view.container.firstChild).toBeNull();

    view.rerender(<AdminPaginationControls compact label="拓扑分页" pageSize={10} pagination={getPagination(25, 1, 10)} onPageSelect={onPageSelect} />);
    expect(screen.getByText('共 25 条')).toBeTruthy();
    expect(screen.queryByText('每页 10 条')).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: '跳转到页码' })).toBeNull();
    expect(screen.getByRole('link', { name: '第 1 页' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('link', { name: '第 2 页' }));
    expect(onPageSelect).toHaveBeenCalledWith(2);

    view.rerender(<AdminPaginationControls compact label="拓扑分页" pageSize={10} pagination={getPagination(0, 1, 10)} onPageSelect={onPageSelect} />);
    expect(screen.getByText('共 0 条')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});
