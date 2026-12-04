import { describe, expect, it, vi } from 'vitest';

import { initializePlatformTheme, PLATFORM_THEME_KEY, PLATFORM_THEMES, resolvePlatformTheme } from './platform-theme';

const preferences = [
  { saved: 'cel', expected: 'cel' },
  { saved: 'data-dense', expected: 'data-dense' },
  { saved: 'classic', expected: 'cel' },
  { saved: null, expected: 'cel' },
  { saved: undefined, expected: 'cel' },
  { saved: '', expected: 'cel' },
  { saved: 'unknown', expected: 'cel' },
  { saved: 'toString', expected: 'cel' },
];

describe('platform theme preference migration', () => {
  it('offers only the two supported themes', () => {
    expect(PLATFORM_THEMES).toEqual({ cel: '赛璐璐', 'data-dense': '数据密集' });
  });

  it.each(preferences)('resolves $saved to $expected at runtime and before first paint', ({ saved, expected }) => {
    expect(resolvePlatformTheme(saved)).toBe(expected);
    const root = { dataset: { platformTheme: 'data-dense' } };
    const storage = { getItem: vi.fn(() => saved) };

    new Function('localStorage', 'document', initializePlatformTheme)(storage, { documentElement: root });

    expect(storage.getItem).toHaveBeenCalledWith(PLATFORM_THEME_KEY);
    expect(root.dataset.platformTheme).toBe(expected);
  });

  it('paints cel when reading browser storage throws', () => {
    const root = { dataset: { platformTheme: 'data-dense' } };
    const storage = { getItem: () => { throw new Error('Storage is blocked'); } };

    expect(() => new Function('localStorage', 'document', initializePlatformTheme)(storage, { documentElement: root })).not.toThrow();
    expect(root.dataset.platformTheme).toBe('cel');
  });
});
