export const PLATFORM_THEME_KEY = 'range-platform-theme';

export const PLATFORM_THEMES = {
  'kontur-paper': '纸感台账',
  'data-dense': '数据密集',
  cel: '赛璐璐',
} as const;

export type PlatformTheme = keyof typeof PLATFORM_THEMES;

export const DEFAULT_PLATFORM_THEME: PlatformTheme = 'kontur-paper';

const supportedPlatformThemes = JSON.stringify(Object.keys(PLATFORM_THEMES));

// Runs before the first paint, including on a reload of a different route.
export const initializePlatformTheme = `document.documentElement.dataset.platformTheme = '${DEFAULT_PLATFORM_THEME}';
try {
  const savedTheme = localStorage.getItem('${PLATFORM_THEME_KEY}');
  document.documentElement.dataset.platformTheme = ${supportedPlatformThemes}.includes(savedTheme) ? savedTheme : '${DEFAULT_PLATFORM_THEME}';
} catch {}`;

export function readExplicitPlatformTheme(value?: string | null): PlatformTheme | null {
  return value && Object.hasOwn(PLATFORM_THEMES, value) ? value as PlatformTheme : null;
}

export function resolvePlatformTheme(value?: string | null): PlatformTheme {
  return readExplicitPlatformTheme(value) ?? DEFAULT_PLATFORM_THEME;
}
