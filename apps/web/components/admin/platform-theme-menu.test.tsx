import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PLATFORM_THEME_KEY, PLATFORM_THEMES, type PlatformTheme } from '@/lib/platform-theme';
import { PlatformThemeMenu, usePlatformTheme } from './platform-theme-menu';

const setItem = vi.fn();

function ThemeProbe() {
  return <output data-testid="active-theme">{usePlatformTheme()}</output>;
}

beforeEach(() => {
  setItem.mockReset();
  vi.stubGlobal('localStorage', { setItem, getItem: vi.fn(() => null) });
  document.documentElement.dataset.platformTheme = 'kontur-paper';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.platformTheme;
});

const themeOrder: PlatformTheme[] = ['kontur-paper', 'data-dense', 'cel'];

describe('platform theme menu', () => {
  it.each(themeOrder)('restores %s and switches all subscribers through its portal menu', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    const view = render(<><PlatformThemeMenu /><ThemeProbe /><ThemeProbe /></>);
    expect(screen.getAllByTestId('active-theme').map(output => output.textContent)).toEqual([theme, theme]);

    const trigger = screen.getByRole('button', { name: '切换主题' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu', { name: '切换主题' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.contains(menu)).toBe(false);
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(['纸感台账', '数据密集', '赛璐璐']);
    expect(screen.queryByText('经典')).toBeNull();
    expect(screen.getByRole('menuitemradio', { name: PLATFORM_THEMES[theme] }).getAttribute('aria-checked')).toBe('true');

    const next = themeOrder[(themeOrder.indexOf(theme) + 1) % themeOrder.length];
    fireEvent.click(screen.getByRole('menuitemradio', { name: PLATFORM_THEMES[next] }));
    expect(document.documentElement.dataset.platformTheme).toBe(next);
    expect(screen.getAllByTestId('active-theme').map(output => output.textContent)).toEqual([next, next]);
    expect(setItem).toHaveBeenCalledWith(PLATFORM_THEME_KEY, next);
  });

  it('keeps the active session theme usable when saving the preference throws', async () => {
    setItem.mockImplementation(() => { throw new Error('Storage is blocked'); });
    render(<><PlatformThemeMenu /><ThemeProbe /></>);
    fireEvent.keyDown(screen.getByRole('button', { name: '切换主题' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '数据密集' }));
    expect(document.documentElement.dataset.platformTheme).toBe('data-dense');
    expect(screen.getByTestId('active-theme').textContent).toBe('data-dense');
  });

  it.each([
    { key: PLATFORM_THEME_KEY, newValue: 'kontur-paper', expected: 'kontur-paper' },
    { key: PLATFORM_THEME_KEY, newValue: 'data-dense', expected: 'data-dense' },
    { key: PLATFORM_THEME_KEY, newValue: 'cel', expected: 'cel' },
    { key: PLATFORM_THEME_KEY, newValue: 'classic', expected: 'kontur-paper' },
    { key: PLATFORM_THEME_KEY, newValue: 'invalid', expected: 'kontur-paper' },
    { key: PLATFORM_THEME_KEY, newValue: null, expected: 'kontur-paper' },
    { key: null, newValue: null, expected: 'kontur-paper' },
    { key: 'unrelated-key', newValue: 'data-dense', expected: 'cel' },
  ])('applies storage changes for $key / $newValue as $expected', ({ key, newValue, expected }) => {
    document.documentElement.dataset.platformTheme = 'cel';
    render(<ThemeProbe />);
    act(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue })));
    expect(document.documentElement.dataset.platformTheme).toBe(expected);
    expect(screen.getByTestId('active-theme').textContent).toBe(expected);
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each([undefined, 'classic', 'invalid'])('uses kontur-paper when the root theme is %s', theme => {
    if (theme === undefined) delete document.documentElement.dataset.platformTheme;
    else document.documentElement.dataset.platformTheme = theme;
    render(<ThemeProbe />);
    expect(screen.getByTestId('active-theme').textContent).toBe('kontur-paper');
  });
});
