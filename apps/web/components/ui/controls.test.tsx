import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Combobox } from './combobox';
import { DateTimePicker, parseLocalDate } from './date-time-picker';
import { AdminDialog } from '../admin/shared/admin-dialog';

afterEach(cleanup);

function DateField({ includeTime = true, initialValue, required }: { includeTime?: boolean; initialValue?: string; required?: boolean }) {
  const [value, setValue] = useState(initialValue ?? (includeTime ? '2026-10-13T16:30' : '2026-10-13'));
  return <form><DateTimePicker aria-label="到期时间" id="expiry" includeTime={includeTime} required={required} value={value} onValueChange={setValue} /><output aria-label="保存值">{value}</output></form>;
}

describe('shared form controls', () => {
  it('allows wheel and touch scrolling in a dialog listbox while keeping the background locked', () => {
    render(<AdminDialog open title="创建实例" onOpenChange={() => {}}>
      <Combobox ariaLabel="镜像" value="" onValueChange={() => {}} options={Array.from({ length: 80 }, (_, index) => ({ value: String(index), label: `镜像 ${index}` }))} />
    </AdminDialog>);
    fireEvent.click(screen.getByRole('combobox', { name: '镜像' }));
    const list = screen.getByRole('listbox', { name: '镜像候选列表' });
    // JSDOM has no layout; provide the scrollable viewport dimensions.
    list.style.overflowY = 'auto';
    Object.defineProperties(list, { scrollHeight: { value: 4000 }, clientHeight: { value: 224 } });
    expect(fireEvent.wheel(list, { deltaY: 80, cancelable: true })).toBe(true);
    fireEvent.touchStart(list, { touches: [{ clientX: 0, clientY: 100 }], changedTouches: [{ clientX: 0, clientY: 100 }] });
    expect(fireEvent.touchMove(list, { touches: [{ clientX: 0, clientY: 20 }], changedTouches: [{ clientX: 0, clientY: 20 }], cancelable: true })).toBe(true);
    expect(fireEvent.wheel(document.body, { deltaY: 80, cancelable: true })).toBe(false);
  });

  it('opens the calendar from the input surface and applies time without submitting the form', () => {
    render(<DateField />);
    const input = screen.getByRole('textbox', { name: '到期时间' });
    fireEvent.click(input);
    const calendar = screen.getByRole('dialog', { name: '选择到期时间' });
    expect(calendar.closest('form')).toBeNull();
    expect(calendar.hasAttribute('data-date-time-picker')).toBe(true);
    // Calendar grid must render synchronously on the first frame with no loading placeholder.
    expect(within(calendar).queryByLabelText('正在加载日历')).toBeNull();
    expect(calendar.querySelector('[aria-busy="true"]')).toBeNull();
    expect(calendar.querySelectorAll('table th').length).toBe(7);
    expect(calendar.querySelectorAll('table button').length).toBeGreaterThanOrEqual(28);
    fireEvent.change(within(calendar).getByLabelText('时间'), { target: { value: '17:45' } });
    expect(screen.getByLabelText('保存值').textContent).toBe('2026-10-13T16:30');
    fireEvent.click(within(calendar).getByRole('button', { name: '确定' }));
    expect(screen.getByLabelText('保存值').textContent).toBe('2026-10-13T17:45');
    expect(document.activeElement).toBe(input);
  });

  it('does not re-toggle or reset draft when clicking the input while already open, and supports day/preset/clear/confirm actions', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 9, 13, 10, 0, 0));
      render(<DateField initialValue="2026-10-13T16:30" />);
      const input = screen.getByRole('textbox', { name: '到期时间' });
      const trigger = screen.getByRole('button', { name: '选择到期时间' });

      // Click input to open synchronously with full calendar grid.
      fireEvent.click(input);
      const popover = screen.getByRole('dialog', { name: '选择到期时间' });
      expect(popover.querySelectorAll('table button').length).toBeGreaterThanOrEqual(28);

      // Select day 20, then click input again — popover stays open and draft is preserved.
      const day20 = within(popover).getAllByRole('button', { name: /20/ }).find(btn => btn.textContent?.trim() === '20');
      expect(day20).toBeTruthy();
      fireEvent.click(day20!);
      fireEvent.click(input);
      expect(screen.getByRole('dialog', { name: '选择到期时间' })).toBe(popover);
      fireEvent.click(within(popover).getByRole('button', { name: '确定' }));
      expect(screen.getByLabelText('保存值').textContent).toBe('2026-10-20T16:30');
      expect(screen.queryByRole('dialog', { name: '选择到期时间' })).toBeNull();

      // Open via trigger button and test quick preset buttons.
      fireEvent.click(trigger);
      const presetPopover = screen.getByRole('dialog', { name: '选择到期时间' });
      fireEvent.click(within(presetPopover).getByRole('button', { name: '4 小时后' }));
      expect(screen.getByLabelText('保存值').textContent).toBe('2026-10-13T14:00');
      expect(screen.queryByRole('dialog', { name: '选择到期时间' })).toBeNull();

      // Open and test Clear button.
      fireEvent.click(input);
      const clearPopover = screen.getByRole('dialog', { name: '选择到期时间' });
      fireEvent.click(within(clearPopover).getByRole('button', { name: '清空' }));
      expect(screen.getByLabelText('保存值').textContent).toBe('');
      expect(screen.queryByRole('dialog', { name: '选择到期时间' })).toBeNull();

      // Trigger toggles open and closed cleanly without double-toggling.
      fireEvent.click(trigger);
      expect(screen.getByRole('dialog', { name: '选择到期时间' })).toBeTruthy();
      fireEvent.click(trigger);
      expect(screen.queryByRole('dialog', { name: '选择到期时间' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports keyboard opening, manual entry and a date-only field', () => {
    render(<DateField includeTime={false} />);
    const input = screen.getByRole('textbox', { name: '到期时间' });
    fireEvent.change(input, { target: { value: '2026-10-14' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('dialog', { name: '选择到期时间' })).toBeTruthy();
    expect(screen.getByLabelText('保存值').textContent).toBe('2026-10-14');
    expect(screen.queryByLabelText('时间')).toBeNull();
  });

  it('keeps local dates and rejects invalid calendar dates and times', () => {
    const date = parseLocalDate('2028-02-29T12:30');
    expect(date?.getFullYear()).toBe(2028);
    expect(date?.getHours()).toBe(12);
    expect(parseLocalDate('2027-02-29T12:30')).toBeUndefined();
    expect(parseLocalDate('2026-10-13T24:01')).toBeUndefined();
    expect(parseLocalDate('2026-13-01', false)).toBeUndefined();
    expect(parseLocalDate('')).toBeUndefined();
  });

  it('preserves browser form validation when a date is typed manually', () => {
    render(<DateField />);
    const input = screen.getByRole('textbox', { name: '到期时间' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2027-02-29 12:30' } });
    expect(input.checkValidity()).toBe(false);
    fireEvent.change(input, { target: { value: '2028-02-29 12:30' } });
    expect(input.checkValidity()).toBe(true);
  });

  it('allows searching and keyboard selection in a portalled listbox', () => {
    const onChange = vi.fn();
    const { container } = render(<div style={{ overflow: 'hidden' }}><Combobox ariaLabel="镜像" value="" onValueChange={onChange} options={[{ value: 'ubuntu', label: 'Ubuntu' }, { value: 'windows', label: 'Windows' }]} /></div>);
    const input = screen.getByRole('combobox', { name: '镜像' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const list = screen.getByRole('listbox', { name: '镜像候选列表' });
    expect(container.contains(list)).toBe(false);
    expect(input.getAttribute('aria-activedescendant')).toBe(within(list).getByRole('option', { name: 'Windows' }).id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('windows');
  });

  it('renders an empty search result and respects disabled controls', () => {
    const props = { ariaLabel: '镜像', value: 'missing', onValueChange: vi.fn(), options: [{ value: 'ubuntu', label: 'Ubuntu' }] };
    const { rerender } = render(<Combobox {...props} />);
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getByText('没有匹配的选项')).toBeTruthy();
    rerender(<Combobox {...props} disabled />);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect((screen.getByRole('combobox') as HTMLInputElement).disabled).toBe(true);
  });

  it('truncates long option labels and descriptions on single lines with full hover titles', () => {
    const description = 'RegionOne · c5c22b1f-d347-4acc-8a8c-bc6e1521867e';
    render(
      <Combobox
        ariaLabel="镜像名"
        value=""
        onValueChange={vi.fn()}
        options={[{ value: 'img-1', label: 'cirros-0.6.2-x86_64', description }]}
      />,
    );
    fireEvent.click(screen.getByRole('combobox', { name: '镜像名' }));
    const option = screen.getByRole('option', { name: 'cirros-0.6.2-x86_64' });
    const titleEl = within(option).getByText('cirros-0.6.2-x86_64');
    const descEl = within(option).getByText(description);
    expect(titleEl.className).toContain('truncate');
    expect(titleEl.getAttribute('title')).toBe('cirros-0.6.2-x86_64');
    expect(descEl.className).toContain('truncate');
    expect(descEl.getAttribute('title')).toBe(description);
  });
});
