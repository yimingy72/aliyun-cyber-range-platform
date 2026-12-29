import { buildAdminApiUrl, formatAdminApiUrl } from './admin-api-base-url';
import { readCloudWorkspaceSelection } from './cloud-workspace-selection';
import { resolveRuntimePublicOrigin } from './runtime-config';

export class AdminApiError extends Error {
  status: number;
  details?: unknown;

  constructor(status: number, message = `Admin API request failed with status ${status}`, details?: unknown) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.details = details;
  }
}

type UnauthorizedListener = (token: string | undefined, error: AdminApiError) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(token: string | undefined, error: AdminApiError): void {
  for (const listener of unauthorizedListeners) {
    try {
      listener(token, error);
    } catch {
      // Listener errors must never mask the API error.
    }
  }
}

export function createAdminHeaders(
  token: string,
  workspaceId: string | null = readCloudWorkspaceSelection(),
  extra?: Record<string, string | undefined>,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (workspaceId) headers['x-cloud-workspace-id'] = workspaceId;
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) headers[key] = value;
    }
  }
  return headers;
}

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export function buildQuery(params?: QueryParams): URLSearchParams {
  const query = new URLSearchParams();
  if (!params) return query;
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  }
  return query;
}

async function parseError(response: Response, fallbackMessage?: string): Promise<AdminApiError> {
  let details: unknown = null;
  try {
    details = await response.json();
  } catch {
    details = null;
  }
  const message =
    details &&
    typeof details === 'object' &&
    'message' in details &&
    typeof (details as { message?: unknown }).message === 'string'
      ? (details as { message: string }).message
      : fallbackMessage ?? `Admin API request failed with status ${response.status}`;
  return new AdminApiError(response.status, message, details);
}

export async function readJson<T>(response: Response, token?: string, fallbackMessage?: string): Promise<T> {
  if (!response.ok) {
    const error = await parseError(response, fallbackMessage);
    if (response.status === 401) notifyUnauthorized(token, error);
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function readText(response: Response, token?: string): Promise<string> {
  if (!response.ok) {
    const error = await parseError(response);
    if (response.status === 401) notifyUnauthorized(token, error);
    throw error;
  }
  return response.text();
}

export async function readBlob(response: Response, token?: string): Promise<Blob> {
  if (!response.ok) {
    const error = await parseError(response);
    if (response.status === 401) notifyUnauthorized(token, error);
    throw error;
  }
  return response.blob();
}

export type ApiRequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: QueryParams;
  body?: unknown;
  workspaceId?: string | null;
  headers?: Record<string, string | undefined>;
  signal?: AbortSignal;
  cache?: RequestCache;
  credentials?: RequestCredentials;
  sameOriginProxy?: boolean;
  responseType?: 'json' | 'text' | 'blob' | 'void';
  fallbackErrorMessage?: string;
};

export async function apiRequest<T = void>(
  baseUrl: string,
  token: string,
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const {
    method = 'GET',
    query,
    body,
    workspaceId = readCloudWorkspaceSelection(),
    headers,
    signal,
    cache,
    credentials,
    sameOriginProxy,
    responseType = 'json',
    fallbackErrorMessage,
  } = options;

  const effectiveBase = sameOriginProxy ? resolveSameOriginProxyApiBaseUrl(baseUrl) : baseUrl;
  let url: string;
  if (query && Object.keys(query).length > 0) {
    const built = buildAdminApiUrl(effectiveBase, path);
    for (const [key, value] of buildQuery(query)) {
      built.searchParams.set(key, value);
    }
    url = formatAdminApiUrl(effectiveBase, built);
  } else {
    url = `${effectiveBase}${path.startsWith('/') ? path : `/${path}`}`;
  }

  const init: RequestInit = {
    method,
    headers: createAdminHeaders(token, workspaceId, headers),
    ...(signal ? { signal } : {}),
    ...(cache ? { cache } : {}),
    ...(credentials ? { credentials } : {}),
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  };

  const response = await fetch(url, init);
  if (responseType === 'text') return (await readText(response, token)) as T;
  if (responseType === 'blob') return (await readBlob(response, token)) as T;
  if (responseType === 'void') {
    if (!response.ok) {
      const error = await parseError(response, fallbackErrorMessage);
      if (response.status === 401) notifyUnauthorized(token, error);
      throw error;
    }
    return undefined as T;
  }
  return readJson<T>(response, token, fallbackErrorMessage);
}

export function resolveSameOriginProxyApiBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  if (typeof window === 'undefined' || !window.location?.origin || !/^https?:\/\//i.test(window.location.origin)) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) return `${window.location.origin}${trimmed}`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.replace(/\/+$/, '') === '/api' && parsed.origin !== window.location.origin) {
      return `${window.location.origin}/api`;
    }
  } catch {
    // Keep original apiBaseUrl when unparseable.
  }
  return trimmed;
}

export function resolveSameOriginContainerProxyUrl(proxyPath: string | null | undefined): string | null {
  if (typeof proxyPath !== 'string') return null;
  const trimmed = proxyPath.trim();
  if (!trimmed.startsWith('/container-proxy/') || trimmed.startsWith('//') || /[\r\n\\]/.test(trimmed)) return null;
  if (typeof window !== 'undefined' && window.location?.origin && /^https?:\/\//i.test(window.location.origin)) {
    const resolved = new URL(trimmed, window.location.origin);
    if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith('/container-proxy/')) return null;
    return resolved.toString();
  }
  return trimmed;
}

export function isVncProxySessionEndpoint(path: string): boolean {
  return /\/(?:open-vnc|class-hosts\/vnc)(?:$|\?)/.test(path);
}

export function resolveSameOriginVncUrl(vncUrl: string | null | undefined, apiBaseUrl: string): string | null {
  if (typeof vncUrl !== 'string') return null;
  const trimmed = vncUrl.trim();
  if (!trimmed) return null;
  const browserOrigin = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '') ? window.location.origin : undefined;
  let parsedVnc: URL;
  try {
    parsedVnc = new URL(trimmed, browserOrigin);
  } catch {
    return null;
  }
  if (parsedVnc.protocol !== 'http:' && parsedVnc.protocol !== 'https:') return null;
  if (browserOrigin && parsedVnc.pathname.startsWith('/vnc-proxy/')) {
    try {
      const parsedApi = new URL(apiBaseUrl, browserOrigin);
      if (parsedApi.pathname.replace(/\/+$/, '') === '/api' && parsedVnc.origin !== browserOrigin) {
        const knownOrigins = new Set<string>();
        if (/^https?:\/\//i.test(apiBaseUrl.trim())) knownOrigins.add(parsedApi.origin);
        const runtimeOrigin = resolveRuntimePublicOrigin();
        if (runtimeOrigin) knownOrigins.add(runtimeOrigin);
        if (knownOrigins.has(parsedVnc.origin)) {
          return new URL(`${parsedVnc.pathname}${parsedVnc.search}${parsedVnc.hash}`, browserOrigin).toString();
        }
      }
    } catch {
      // Keep parsedVnc as-is if apiBaseUrl is not a valid URL.
    }
  }
  return parsedVnc.toString();
}

const HTTPS_ONLY_CLOUD_VNC_HOSTS = new Set(['g.alicdn.com', 'img.qcloud.com']);

export function resolveAllowedVncEmbedUrl(rawUrl: string | null | undefined, apiBaseUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  const isRelativeVncProxy = trimmed.startsWith('/vnc-proxy/');
  if (!isRelativeVncProxy && !/^https?:\/\//i.test(trimmed)) return null;
  const browserOrigin = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '') ? window.location.origin : undefined;
  let rawParsed: URL;
  try {
    rawParsed = new URL(trimmed, isRelativeVncProxy ? browserOrigin : undefined);
  } catch {
    return null;
  }
  if ((rawParsed.protocol !== 'http:' && rawParsed.protocol !== 'https:') || !rawParsed.hostname || rawParsed.username || rawParsed.password) return null;
  if (isRelativeVncProxy && (!rawParsed.pathname.startsWith('/vnc-proxy/') || (browserOrigin && rawParsed.origin !== browserOrigin))) return null;

  const aligned = resolveSameOriginVncUrl(trimmed, apiBaseUrl);
  if (!aligned) return null;
  let parsed: URL;
  try {
    parsed = new URL(aligned);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) return null;
  if (isRelativeVncProxy && !parsed.pathname.startsWith('/vnc-proxy/')) return null;
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (HTTPS_ONLY_CLOUD_VNC_HOSTS.has(normalizedHost) && parsed.protocol !== 'https:') return null;
  return parsed.toString();
}

export type ConfirmableOperation = { idempotencyKey: string; confirmationId?: string };

export async function confirmablePost<T, TEnvelope = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  path: string,
  body: unknown,
  operation: ConfirmableOperation,
  options: {
    signal?: AbortSignal;
    fallbackErrorMessage?: string;
    workspaceMismatchMessage: string;
    verifyEnvelope: (envelope: TEnvelope) => void;
  },
): Promise<T> {
  const workspace = readCloudWorkspaceSelection();
  const send = () => {
    options.signal?.throwIfAborted();
    if (readCloudWorkspaceSelection() !== workspace) {
      throw new Error(options.workspaceMismatchMessage);
    }
    return apiRequest<T>(baseUrl, token, path, {
      method: 'POST',
      body,
      workspaceId: workspace,
      signal: options.signal,
      fallbackErrorMessage: options.fallbackErrorMessage,
      headers: {
        'x-idempotency-key': operation.idempotencyKey,
        'x-confirmation-id': operation.confirmationId,
      },
    });
  };
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof AdminApiError) || error.status !== 409 || operation.confirmationId) throw error;
    const envelope = error.details as (TEnvelope & { code?: string; confirmationId?: string; idempotencyKey?: string }) | null;
    if (!envelope || envelope.code !== 'CONFIRMATION_REQUIRED') throw error;
    if (!envelope.confirmationId || envelope.idempotencyKey !== operation.idempotencyKey) {
      throw new Error('服务端确认信息与当前请求不符，未执行操作。');
    }
    options.verifyEnvelope(envelope);
    operation.confirmationId = envelope.confirmationId;
    return send();
  }
}
