import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PLATFORM_THEME, initializePlatformTheme, PLATFORM_THEME_KEY, PLATFORM_THEMES, resolvePlatformTheme } from './platform-theme';

const preferences = [
  { saved: 'data-dense', expected: 'data-dense' },
  { saved: 'cel', expected: 'cel' },
  { saved: 'kontur-paper', expected: 'kontur-paper' },
  { saved: 'classic', expected: 'data-dense' },
  { saved: null, expected: 'data-dense' },
  { saved: undefined, expected: 'data-dense' },
  { saved: '', expected: 'data-dense' },
  { saved: 'unknown', expected: 'data-dense' },
  { saved: 'toString', expected: 'data-dense' },
];

describe('platform theme preference migration', () => {
  it('offers the three supported themes with data-dense as default', () => {
    expect(DEFAULT_PLATFORM_THEME).toBe('data-dense');
    expect(PLATFORM_THEMES).toEqual({
      'data-dense': '数据密集',
      cel: '赛璐璐',
      'kontur-paper': '纸感台账',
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

  it('paints data-dense when reading browser storage throws', () => {
    const root = { dataset: { platformTheme: 'cel' } };
    const storage = { getItem: () => { throw new Error('Storage is blocked'); } };

    expect(() => new Function('localStorage', 'document', initializePlatformTheme)(storage, { documentElement: root })).not.toThrow();
    expect(root.dataset.platformTheme).toBe('data-dense');
  });
});
