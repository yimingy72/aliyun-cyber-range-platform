import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PLATFORM_THEME, initializePlatformTheme, PLATFORM_THEME_KEY, PLATFORM_THEMES, resolvePlatformTheme } from './platform-theme';

const preferences = [
  { saved: 'kontur-paper', expected: 'kontur-paper' },
  { saved: 'data-dense', expected: 'data-dense' },
  { saved: 'cel', expected: 'cel' },
  { saved: 'classic', expected: 'kontur-paper' },
  { saved: null, expected: 'kontur-paper' },
  { saved: undefined, expected: 'kontur-paper' },
  { saved: '', expected: 'kontur-paper' },
  { saved: 'unknown', expected: 'kontur-paper' },
  { saved: 'toString', expected: 'kontur-paper' },
];

describe('platform theme preference migration', () => {
  it('offers the three supported themes with kontur-paper first and as default', () => {
    expect(DEFAULT_PLATFORM_THEME).toBe('kontur-paper');
    expect(Object.keys(PLATFORM_THEMES)).toEqual(['kontur-paper', 'data-dense', 'cel']);
    expect(PLATFORM_THEMES).toEqual({
      'kontur-paper': '纸感台账',
      'data-dense': '数据密集',
      cel: '赛璐璐',
    });
  });

  it.each(preferences)('resolves $saved to $expected at runtime and before first paint', ({ saved, expected }) => {
    expect(resolvePlatformTheme(saved)).toBe(expected);
    const root = { dataset: { platformTheme: 'cel' } };
    const storage = { getItem: vi.fn(() => saved) };

    new Function('localStorage', 'document', initializePlatformTheme)(storage, { documentElement: root });

    expect(storage.getItem).toHaveBeenCalledWith(PLATFORM_THEME_KEY);
    expect(root.dataset.platformTheme).toBe(expected);
  });

  it('paints kontur-paper when reading browser storage throws', () => {
    const root = { dataset: { platformTheme: 'cel' } };
    const storage = { getItem: () => { throw new Error('Storage is blocked'); } };

    expect(() => new Function('localStorage', 'document', initializePlatformTheme)(storage, { documentElement: root })).not.toThrow();
    expect(root.dataset.platformTheme).toBe('kontur-paper');
  });
});
