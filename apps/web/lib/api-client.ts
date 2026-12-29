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
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) headers[k] = v;
    }
  }
  return headers;
}

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export function buildQuery(params?: QueryParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') query.set(k, String(v));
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
  const msg =
    details && typeof details === 'object' && 'message' in details && typeof (details as { message?: unknown }).message === 'string'
      ? (details as { message: string }).message
      : (fallbackMessage ?? `Admin API request failed with status ${response.status}`);
  return new AdminApiError(response.status, msg, details);
}

async function assertOk(response: Response, token?: string, fallbackMessage?: string): Promise<void> {
  if (response.ok) return;
  const error = await parseError(response, fallbackMessage);
  if (response.status === 401) notifyUnauthorized(token, error);
  throw error;
}

export async function readJson<T>(response: Response, token?: string, fallbackMessage?: string): Promise<T> {
  await assertOk(response, token, fallbackMessage);
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

export async function readText(response: Response, token?: string): Promise<string> {
  await assertOk(response, token);
  return response.text();
}

export async function readBlob(response: Response, token?: string): Promise<Blob> {
  await assertOk(response, token);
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
    for (const [k, v] of buildQuery(query)) built.searchParams.set(k, v);
    url = formatAdminApiUrl(effectiveBase, built);
  } else {
    url = `${effectiveBase}${path.startsWith('/') ? path : `/${path}`}`;
  }
  const response = await fetch(url, {
    method,
    headers: createAdminHeaders(token, workspaceId, headers),
    ...(signal ? { signal } : {}),
    ...(cache ? { cache } : {}),
    ...(credentials ? { credentials } : {}),
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  if (responseType === 'text') return (await readText(response, token)) as T;
  if (responseType === 'blob') return (await readBlob(response, token)) as T;
  if (responseType === 'void') {
    await assertOk(response, token, fallbackErrorMessage);
    return undefined as T;
  }
  return readJson<T>(response, token, fallbackErrorMessage);
}

const getBrowserOrigin = () =>
  typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '') ? window.location.origin : undefined;

function parseSafeHttpUrl(raw: string, base?: string): URL | null {
  try {
    const parsed = new URL(raw, base);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveSameOriginProxyApiBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  const browserOrigin = getBrowserOrigin();
  if (!browserOrigin) return trimmed;
  if (trimmed.startsWith('/')) return `${browserOrigin}${trimmed}`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.replace(/\/+$/, '') === '/api' && parsed.origin !== browserOrigin) {
      return `${browserOrigin}/api`;
    }
  } catch {
    // Keep original apiBaseUrl when unparseable.
  }
  return trimmed;
}

export function resolveSameOriginContainerProxyUrl(proxyPath: string | null | undefined): string | null {
  if (typeof proxyPath !== 'string') return null;
  const trimmed = proxyPath.trim();
  if (!trimmed.startsWith('/container-proxy/') || trimmed.startsWith('//') || /[\r\n\\]/.test(trimmed)) {
    return null;
  }
  const browserOrigin = getBrowserOrigin();
  if (!browserOrigin) return trimmed;
  const resolved = new URL(trimmed, browserOrigin);
  return resolved.origin === browserOrigin && resolved.pathname.startsWith('/container-proxy/')
    ? resolved.toString()
    : null;
}

export const isVncProxySessionEndpoint = (path: string) => /\/(?:open-vnc|class-hosts\/vnc)(?:$|\?)/.test(path);

export function resolveSameOriginVncUrl(vncUrl: string | null | undefined, apiBaseUrl: string): string | null {
  if (typeof vncUrl !== 'string' || !vncUrl.trim()) return null;
  const browserOrigin = getBrowserOrigin();
  let parsedVnc: URL;
  try {
    parsedVnc = new URL(vncUrl.trim(), browserOrigin);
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
  const browserOrigin = getBrowserOrigin();
  const rawParsed = parseSafeHttpUrl(trimmed, isRelativeVncProxy ? browserOrigin : undefined);
  if (
    !rawParsed
    || (isRelativeVncProxy && (!rawParsed.pathname.startsWith('/vnc-proxy/') || (browserOrigin && rawParsed.origin !== browserOrigin)))
  ) {
    return null;
  }

  const aligned = resolveSameOriginVncUrl(trimmed, apiBaseUrl);
  const parsed = aligned ? parseSafeHttpUrl(aligned) : null;
  if (!parsed || (isRelativeVncProxy && !parsed.pathname.startsWith('/vnc-proxy/'))) return null;
  if (HTTPS_ONLY_CLOUD_VNC_HOSTS.has(parsed.hostname.toLowerCase().replace(/\.+$/, '')) && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.toString();
}

export type ConfirmableOperation = {
  idempotencyKey: string;
  confirmationId?: string;
};

export async function confirmablePost<T, TEnvelope = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  path: string,
  body: unknown,
  operation: ConfirmableOperation,
  options: {
    signal?: AbortSignal;
    workspaceId?: string | null;
    fallbackErrorMessage?: string;
    workspaceMismatchMessage?: string;
    envelopeMismatchMessage?: string;
    verifyEnvelope: (envelope: TEnvelope) => void;
  },
): Promise<T> {
  const hasExplicitWorkspace = options.workspaceId !== undefined;
  const workspace = hasExplicitWorkspace ? options.workspaceId : readCloudWorkspaceSelection();
  const send = () => {
    options.signal?.throwIfAborted();
    if (!hasExplicitWorkspace && readCloudWorkspaceSelection() !== workspace) {
      throw new Error(options.workspaceMismatchMessage ?? '管理范围已切换，未继续执行操作。');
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
    if (
      typeof envelope.confirmationId !== 'string'
      || !envelope.confirmationId
      || envelope.idempotencyKey !== operation.idempotencyKey
    ) {
      throw new Error(options.envelopeMismatchMessage ?? '服务端确认信息与当前请求不符，未执行操作。');
    }
    options.verifyEnvelope(envelope);
    operation.confirmationId = envelope.confirmationId;
    return send();
  }
}
