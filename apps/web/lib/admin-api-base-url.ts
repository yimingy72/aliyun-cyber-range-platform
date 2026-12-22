import { resolveRuntimeApiBaseUrl } from './runtime-config';

export function resolveAdminApiBaseUrl(value?: string) {
  return resolveRuntimeApiBaseUrl(value);
}

/**
 * Safely constructs a `URL` for query-param manipulation even when `apiBaseUrl`
 * is a same-origin relative path such as `/api`.
 */
export function buildAdminApiUrl(apiBaseUrl: string, path: string): URL {
  const normalizedBase = apiBaseUrl.trim().replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const combined = `${normalizedBase}${normalizedPath}`;
  if (/^https?:\/\//i.test(combined)) {
    return new URL(combined);
  }
  const baseOrigin =
    typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '')
      ? window.location.origin
      : 'http://localhost';
  return new URL(combined, baseOrigin);
}

/**
 * Formats a `URL` produced by `buildAdminApiUrl` back into a relative path when
 * `apiBaseUrl` is relative, or an absolute URL string otherwise.
 */
export function formatAdminApiUrl(apiBaseUrl: string, url: URL): string {
  return /^https?:\/\//i.test(apiBaseUrl.trim())
    ? url.toString()
    : `${url.pathname}${url.search}${url.hash}`;
}
