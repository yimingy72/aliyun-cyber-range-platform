import { createHash } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';

import {
  isBlockedMetadataHost,
  type OpenStackAuthSession,
  type OpenStackUploadStreamData,
} from './openstack-types';

export const OPENSTACK_TOKEN_REFRESH_LEAD_MS = 60_000;
export const OPENSTACK_MAX_PAGINATION_PAGES = 100;
export const OPENSTACK_SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export const OPENSTACK_RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export class BoundedTtlCache<T> {
  private readonly store = new Map<string, { value: T; expiresAt: number }>();

  constructor(private readonly maxEntries: number) {}

  get(key: string, minRemainingMs = 0): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt - Date.now() <= minRemainingMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, expiresAt: number, pruneLeadMs = 0): void {
    const now = Date.now();
    for (const [existingKey, existing] of this.store.entries()) {
      if (existing.expiresAt - now <= pruneLeadMs) {
        this.store.delete(existingKey);
      }
    }
    this.store.delete(key);
    while (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAt });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

export const openStackTokenCache = new BoundedTtlCache<OpenStackAuthSession>(128);
export const openStackInFlightAuth = new Map<string, Promise<OpenStackAuthSession>>();

export function clearOpenStackTokenCache(): void {
  openStackTokenCache.clear();
  openStackInFlightAuth.clear();
}

export class OpenStackRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly service?: string;
  readonly operation?: string;
  readonly requestId?: string;
  readonly retryable: boolean;

  constructor(input: {
    status: number;
    code: string;
    message?: string;
    service?: string;
    operation?: string;
    requestId?: string;
    retryable?: boolean;
  }) {
    const scope =
      input.service && input.operation
        ? ` (${input.service}:${input.operation})`
        : input.service
          ? ` (${input.service})`
          : '';
    const requestPart = input.requestId ? ` [requestId=${input.requestId}]` : '';
    super(
      input.message ||
        `OpenStack request failed${scope}: HTTP ${input.status} ${input.code}${requestPart}`,
    );
    this.name = 'OpenStackRequestError';
    this.status = input.status;
    this.code = input.code;
    this.service = input.service;
    this.operation = input.operation;
    this.requestId = input.requestId;
    this.retryable =
      input.retryable ?? (input.status === 0 || OPENSTACK_RETRYABLE_HTTP_STATUSES.has(input.status));
  }
}

export function hashOpenStackKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sanitizeOpenStackErrorSnippet(
  raw: string,
  secrets: readonly (string | undefined)[],
  maxLength = 300,
): string {
  let clean = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/x-auth-token\s*[:=]\s*\S+/gi, 'X-Auth-Token=***')
    .trim()
    .slice(0, maxLength);
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && clean.includes(secret)) {
      clean = clean.split(secret).join('***');
    }
  }
  return clean;
}

export function readSafeOpenStackRequestId(
  headers: Headers,
  secrets: readonly (string | undefined)[],
): string | undefined {
  const raw = headers.get('x-openstack-request-id') ?? headers.get('x-compute-request-id');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(trimmed)) return undefined;
  if (secrets.some((secret) => secret && trimmed.includes(secret))) return undefined;
  return trimmed;
}

export function ensureVersionedBaseUrl(endpointUrl: string, versionPath: string): string {
  const trimmed = endpointUrl.replace(/\/+$/, '');
  const versionRegex = new RegExp(`/${versionPath.replace('.', '\\.')}(?:/.*)?$`);
  if (versionRegex.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/${versionPath}`;
}

export function validateOpenStackEndpointUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (isBlockedMetadataHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function appendOpenStackQuery(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${normalizedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

export function resolveSameOriginNextLink(
  serviceBaseUrl: string,
  nextHref: string,
  service = 'openstack',
  operation = 'paginate',
): string {
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(serviceBaseUrl);
    resolved = new URL(nextHref, base);
  } catch {
    throw new OpenStackRequestError({
      status: 502,
      code: 'UNTRUSTED_PAGINATION_URL',
      message: `OpenStack ${service}:${operation} returned an invalid pagination URL`,
      service,
      operation,
      retryable: false,
    });
  }
  if (
    resolved.origin !== base.origin ||
    resolved.protocol !== base.protocol ||
    resolved.username !== '' ||
    resolved.password !== ''
  ) {
    throw new OpenStackRequestError({
      status: 502,
      code: 'UNTRUSTED_PAGINATION_URL',
      message: `OpenStack ${service}:${operation} pagination URL crosses origin or protocol boundary`,
      service,
      operation,
      retryable: false,
    });
  }
  return resolved.toString();
}

export async function paginateOpenStackLinks<T>(input: {
  service: string;
  operation: string;
  baseUrl: string;
  initialUrl: string;
  itemsKey: string;
  linksKey?: string;
  nextField?: string;
  maxPages?: number;
  requireStringId?: boolean;
  fetchPage: (url: string) => Promise<Record<string, unknown>>;
  parse: (raw: Record<string, unknown>) => T;
}): Promise<T[]> {
  const maxPages = Math.max(1, Math.min(input.maxPages ?? OPENSTACK_MAX_PAGINATION_PAGES, OPENSTACK_MAX_PAGINATION_PAGES));
  let nextUrl: string | null = input.initialUrl;
  const seenIds = new Set<string>();
  const visitedUrls = new Set<string>();
  const results: T[] = [];

  for (let page = 0; page < maxPages && nextUrl; page += 1) {
    const currentUrl: string = nextUrl;
    if (visitedUrls.has(currentUrl)) break;
    visitedUrls.add(currentUrl);
    const data = await input.fetchPage(currentUrl);
    const rows = Array.isArray(data?.[input.itemsKey]) ? (data[input.itemsKey] as unknown[]) : [];
    for (const rawItem of rows) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      const itemId = typeof item.id === 'string' && item.id ? item.id : null;
      if (input.requireStringId && !itemId) continue;
      if (itemId && seenIds.has(itemId)) continue;
      if (itemId) seenIds.add(itemId);
      results.push(input.parse(item));
    }

    let nextHref: string | null = null;
    if (input.linksKey) {
      const rawLinks = data?.[input.linksKey];
      const link = Array.isArray(rawLinks)
        ? rawLinks.find(
            (entry): entry is { rel?: string; href?: string } =>
              Boolean(
                entry &&
                  typeof entry === 'object' &&
                  (entry as { rel?: unknown }).rel === 'next' &&
                  typeof (entry as { href?: unknown }).href === 'string',
              ),
          )
        : undefined;
      nextHref = link?.href ?? null;
    } else if (input.nextField) {
      const rawNext = data?.[input.nextField];
      nextHref = typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;
    }

    if (!nextHref) {
      nextUrl = null;
      continue;
    }
    const resolved =
      nextHref !== currentUrl
        ? resolveSameOriginNextLink(input.baseUrl, nextHref, input.service, input.operation)
        : null;
    nextUrl = resolved && resolved !== currentUrl ? resolved : null;
  }

  return results;
}

export function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return Boolean(
    value && typeof value === 'object' && typeof (value as ReadableStream).getReader === 'function',
  );
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return Boolean(value && typeof value === 'object' && Symbol.asyncIterator in (value as object));
}

export function toWebReadableStream(data: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = data[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    async cancel() {
      if (typeof iterator.return === 'function') {
        await iterator.return();
      }
    },
  });
}

export function toNodeReadable(data: OpenStackUploadStreamData): Readable {
  if (data instanceof Readable) {
    return data;
  }
  if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
    return Readable.from([Buffer.from(data)]);
  }
  if (isReadableStream(data)) {
    return Readable.fromWeb(data as unknown as import('node:stream/web').ReadableStream);
  }
  return Readable.from(data);
}

export async function nodeTlsRequest(input: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | OpenStackUploadStreamData;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  insecure: boolean;
  caCert?: string;
}): Promise<Response> {
  if (input.abortSignal?.aborted) {
    throw new Error('OpenStack request aborted');
  }
  const parsed = new URL(input.url);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps
    ? new https.Agent({
        rejectUnauthorized: !input.insecure,
        ...(input.caCert ? { ca: input.caCert } : {}),
        keepAlive: false,
      })
    : undefined;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let readable: Readable | null = null;
    let activeRes: http.IncomingMessage | null = null;
    let req: http.ClientRequest | null = null;

    const onAbort = () => {
      finishReject(new Error('OpenStack request aborted'));
    };

    const cleanup = (destroyStreams: boolean) => {
      clearTimeout(totalTimer);
      input.abortSignal?.removeEventListener('abort', onAbort);
      if (destroyStreams) {
        if (readable) {
          try {
            if (req) readable.unpipe(req);
          } catch {
            // ignore unpipe error during teardown
          }
          if (!readable.destroyed) readable.destroy();
        }
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
      }
      agent?.destroy();
    };

    const finishResolve = (response: Response) => {
      if (settled) return;
      settled = true;
      cleanup(false);
      resolve(response);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    input.abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (input.abortSignal?.aborted) {
      finishReject(new Error('OpenStack request aborted'));
      return;
    }

    const totalTimer = setTimeout(() => {
      finishReject(new Error('OpenStack request timed out'));
    }, Math.max(1, input.timeoutMs));
    totalTimer.unref?.();

    req = transport.request(
      parsed,
      {
        method: input.method,
        headers: input.headers,
        agent,
        timeout: input.timeoutMs,
      },
      (res) => {
        activeRes = res;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('aborted', () => {
          finishReject(new Error('OpenStack response stream aborted prematurely'));
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error('OpenStack response closed before completion'));
          }
        });
        res.on('end', () => {
          try {
            const status = res.statusCode ?? 500;
            const headers = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              if (Array.isArray(value)) {
                for (const item of value) headers.append(key, item);
              } else {
                headers.set(key, value);
              }
            }
            const rawBody = Buffer.concat(chunks);
            const nullBodyStatus = status === 204 || status === 205 || status === 304;
            finishResolve(new Response(nullBodyStatus ? null : rawBody, { status, headers }));
          } catch (error) {
            finishReject(error);
          }
        });
        res.on('error', finishReject);
      },
    );

    req.on('timeout', () => {
      finishReject(new Error('OpenStack request timed out'));
    });
    req.on('error', finishReject);
    req.on('close', () => {
      if (!settled && readable && !readable.readableEnded) {
        try {
          if (req) readable.unpipe(req);
        } catch {
          // ignore
        }
        if (!readable.destroyed) readable.destroy();
      }
    });

    if (input.body === undefined) {
      req.end();
      return;
    }
    if (
      typeof input.body === 'string' ||
      input.body instanceof Uint8Array ||
      Buffer.isBuffer(input.body)
    ) {
      req.end(input.body);
      return;
    }
    try {
      readable = toNodeReadable(input.body);
      readable.on('error', finishReject);
      readable.pipe(req);
    } catch (error) {
      finishReject(error);
    }
  });
}

export async function dispatchOpenStackHttp(input: {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string | OpenStackUploadStreamData;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
  insecure?: boolean;
  caCert?: string;
}): Promise<Response> {
  const headers = input.headers ?? {};
  const useCustomTls =
    !input.fetchImpl &&
    input.url.startsWith('https://') &&
    (input.insecure === true || Boolean(input.caCert));

  if (useCustomTls) {
    return nodeTlsRequest({
      url: input.url,
      method: input.method,
      headers,
      body: input.body,
      timeoutMs: input.timeoutMs,
      abortSignal: input.abortSignal,
      insecure: input.insecure === true,
      caCert: input.caCert,
    });
  }

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  let body: BodyInit | undefined;
  let needsDuplex = false;

  if (input.body !== undefined) {
    if (typeof input.body === 'string') {
      body = input.body;
    } else if (input.body instanceof Uint8Array || Buffer.isBuffer(input.body)) {
      body = Buffer.from(input.body);
    } else if (isReadableStream(input.body)) {
      body = input.body as unknown as BodyInit;
      needsDuplex = true;
    } else if (isAsyncIterable(input.body)) {
      body = toWebReadableStream(input.body) as unknown as BodyInit;
      needsDuplex = true;
    }
  }

  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const signal = input.abortSignal
    ? AbortSignal.any([input.abortSignal, timeoutSignal])
    : timeoutSignal;

  const init: RequestInit & { duplex?: 'half' } = {
    method: input.method,
    headers,
    body,
    redirect: 'error',
    signal,
    ...(needsDuplex ? { duplex: 'half' } : {}),
  };

  return fetchFn(input.url, init);
}
