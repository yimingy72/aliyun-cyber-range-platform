import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';

import { OpenStackClient, OpenStackRequestError, nodeTlsRequest } from './openstack-client';
import {
  isBlockedMetadataHost,
  normalizeOpenStackAuthUrl,
  type OpenStackAuthSession,
  type OpenStackClientConfig,
  type OpenStackUploadStreamData,
} from './openstack-types';

const OBJECT_STORAGE_CACHE_TTL_MS = 60_000;
const TEMP_URL_KEY_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_SWIFT_TIMEOUT_MS = 30_000;
const DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS = 30 * 60_000;
const OBJECT_STORE_SERVICE_TYPES = ['object-store', 'object-storage'] as const;

type CachedBoolean = { value: boolean; expiresAt: number };
type CachedString = { value: string; expiresAt: number };

const objectStorageCache = new Map<string, CachedBoolean>();
const tempUrlKeyCache = new Map<string, CachedString>();

export function clearOpenStackObjectStorageCache(): void {
  objectStorageCache.clear();
}

export function clearOpenStackTempUrlKeyCache(): void {
  tempUrlKeyCache.clear();
}

export type OpenStackSwiftObject = {
  name: string;
  bytes: number;
  hash?: string;
  contentType?: string;
  lastModified?: string;
};

export type OpenStackSwiftPutOptions = {
  regionId?: string;
  contentType?: string;
  contentLength?: number;
  deleteAtEpochSec?: number;
  metadata?: Record<string, string>;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
};

export type OpenStackSwiftTempUrlInput = {
  endpointUrl: string;
  container: string;
  objectKey: string;
  tempUrlKey: string;
  method?: 'GET' | 'HEAD';
  expiresAtEpochSec: number;
  filename?: string;
  publicBaseUrl?: string;
};

export type GlanceDownloadStream = {
  stream: Readable;
  contentLength?: number;
  contentType: string;
  abort: () => void;
};

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function encodeSwiftObjectKey(objectKey: string): string {
  return objectKey
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function assertContainerName(container: string): string {
  const trimmed = container.trim();
  if (!trimmed || trimmed.length > 256 || /[/\\?#\r\n\t\s]/.test(trimmed)) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_SWIFT_CONTAINER',
      message: 'Invalid OpenStack Swift container name',
      service: 'object-store',
      operation: 'validateContainer',
      retryable: false,
    });
  }
  return trimmed;
}

function assertObjectKey(objectKey: string): string {
  const trimmed = objectKey.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_SWIFT_OBJECT_KEY',
      message: 'Invalid OpenStack Swift object key',
      service: 'object-store',
      operation: 'validateObjectKey',
      retryable: false,
    });
  }
  return trimmed;
}

export function sanitizeDownloadFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/["\\\r\n/]/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^_+/, '');
  return (cleaned || 'image-export.bin').slice(0, 180);
}

function ensureVersionedBaseUrl(endpointUrl: string, versionPath: string): string {
  const trimmed = endpointUrl.replace(/\/+$/, '');
  const versionRegex = new RegExp(`/${versionPath.replace('.', '\\.')}(?:/.*)?$`);
  if (versionRegex.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/${versionPath}`;
}

function validateEndpointUrl(rawUrl: string): URL | null {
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

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return Boolean(value && typeof value === 'object' && typeof (value as ReadableStream).getReader === 'function');
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return Boolean(value && typeof value === 'object' && Symbol.asyncIterator in (value as object));
}

function toWebReadableStream(data: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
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

function sanitizeSwiftErrorSnippet(raw: string, secrets: readonly (string | undefined)[]): string {
  let clean = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/x-auth-token\s*[:=]\s*\S+/gi, 'X-Auth-Token=***')
    .trim()
    .slice(0, 240);
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && clean.includes(secret)) {
      clean = clean.split(secret).join('***');
    }
  }
  return clean;
}

/**
 * Generates an OpenStack Swift TempURL v1 signed with HMAC-SHA256.
 * Per OpenStack Swift TempURL spec, the HMAC payload is:
 *   `${method}\n${expiresAtEpochSec}\n${canonicalPathname}`
 * where `canonicalPathname` starts at `/v1/...` without query string.
 */
export function generateSwiftTempUrl(input: OpenStackSwiftTempUrlInput): string {
  const method = input.method ?? 'GET';
  const container = assertContainerName(input.container);
  const objectKey = assertObjectKey(input.objectKey);
  if (!input.tempUrlKey?.trim()) {
    throw new OpenStackRequestError({
      status: 500,
      code: 'MISSING_TEMP_URL_KEY',
      message: 'Swift Temp-URL key is required',
      service: 'object-store',
      operation: 'generateTempUrl',
      retryable: false,
    });
  }
  if (!Number.isSafeInteger(input.expiresAtEpochSec) || input.expiresAtEpochSec <= 0) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_TEMP_URL_EXPIRY',
      message: 'Swift Temp-URL expiry must be a positive Unix timestamp',
      service: 'object-store',
      operation: 'generateTempUrl',
      retryable: false,
    });
  }

  const endpointParsed = validateEndpointUrl(input.endpointUrl);
  if (!endpointParsed) {
    throw new OpenStackRequestError({
      status: 502,
      code: 'INVALID_SWIFT_ENDPOINT',
      message: 'OpenStack Swift endpoint URL is invalid',
      service: 'object-store',
      operation: 'generateTempUrl',
      retryable: false,
    });
  }

  const basePath = endpointParsed.pathname.replace(/\/+$/, '');
  const objectPath = `${basePath}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(objectKey)}`;
  const hmacPayload = `${method}\n${input.expiresAtEpochSec}\n${objectPath}`;
  const signature = createHmac('sha256', input.tempUrlKey).update(hmacPayload).digest('hex');

  let finalOrigin = endpointParsed.origin;
  let finalPathname = objectPath;
  if (input.publicBaseUrl?.trim()) {
    const publicBase = new URL(normalizeOpenStackAuthUrl(input.publicBaseUrl));
    const publicPrefix = publicBase.pathname.replace(/\/+$/, '');
    finalOrigin = publicBase.origin;
    finalPathname =
      publicPrefix && !objectPath.startsWith(`${publicPrefix}/`) && objectPath !== publicPrefix
        ? `${publicPrefix}${objectPath}`
        : objectPath;
  }

  const signedUrl = new URL(finalOrigin);
  signedUrl.pathname = finalPathname;
  signedUrl.searchParams.set('temp_url_sig', signature);
  signedUrl.searchParams.set('temp_url_expires', String(input.expiresAtEpochSec));
  if (input.filename?.trim()) {
    signedUrl.searchParams.set('temp_url_filename', sanitizeDownloadFilename(input.filename));
  }
  return signedUrl.toString();
}

export class OpenStackSwiftClient {
  private readonly normalizedAuthUrl: string;
  private readonly client: OpenStackClient;
  private readonly cacheKeyPrefix: string;

  constructor(
    private readonly config: OpenStackClientConfig,
    existingClient?: OpenStackClient,
  ) {
    this.normalizedAuthUrl = normalizeOpenStackAuthUrl(config.authUrl);
    this.client = existingClient ?? new OpenStackClient(config);
    this.cacheKeyPrefix = hashKey(
      JSON.stringify([
        this.normalizedAuthUrl,
        config.authType,
        config.accessKeyId,
        config.projectId ?? '',
        config.projectName ?? '',
        config.endpointInterface ?? '',
      ]),
    );
  }

  /**
   * Resolves the Swift `object-store` endpoint from a Keystone v3 auth session catalog.
   * Returns `null` when Swift is not deployed in the cluster/region.
   */
  resolveObjectStoreEndpoint(session: OpenStackAuthSession, regionId?: string): string | null {
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const interfaceOrder: readonly string[] = explicitInternal
      ? ['internal', 'public']
      : ['public', 'internal'];

    for (const serviceType of OBJECT_STORE_SERVICE_TYPES) {
      const matchingServices = session.catalog.filter((svc) => svc.type === serviceType);
      if (matchingServices.length === 0) continue;

      const endpoints = matchingServices.flatMap((svc) => svc.endpoints);
      const regionMatched = targetRegion
        ? endpoints.filter((ep) => (ep.region_id ?? ep.region) === targetRegion)
        : endpoints;

      for (const iface of interfaceOrder) {
        const candidates = regionMatched.filter((ep) => ep.interface === iface && ep.url.trim());
        for (const candidate of candidates) {
          const parsed = validateEndpointUrl(candidate.url);
          if (!parsed) continue;
          if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
            continue;
          }
          return candidate.url.trim().replace(/\/+$/, '');
        }
      }
    }
    return null;
  }

  /**
   * Probes whether the OpenStack Keystone Service Catalog exposes an `object-store` (Swift) endpoint.
   */
  async hasObjectStorage(regionId?: string, options: { skipCache?: boolean } = {}): Promise<boolean> {
    const targetRegion = (regionId ?? this.config.regionId ?? '').trim();
    const cacheKey = `${this.cacheKeyPrefix}:${targetRegion}`;
    if (!options.skipCache) {
      const cached = objectStorageCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
      }
    }
    const session = await this.client.authenticate();
    const available = this.resolveObjectStoreEndpoint(session, targetRegion || undefined) !== null;
    objectStorageCache.set(cacheKey, {
      value: available,
      expiresAt: Date.now() + OBJECT_STORAGE_CACHE_TTL_MS,
    });
    return available;
  }

  async getEndpointUrl(regionId?: string): Promise<string> {
    const session = await this.client.authenticate();
    const endpoint = this.resolveObjectStoreEndpoint(session, regionId);
    if (!endpoint) {
      throw new OpenStackRequestError({
        status: 404,
        code: 'OBJECT_STORE_ENDPOINT_NOT_FOUND',
        message: 'OpenStack Keystone catalog does not advertise an object-store (Swift) endpoint',
        service: 'object-store',
        operation: 'resolveEndpoint',
        retryable: false,
      });
    }
    return endpoint;
  }

  async ensureContainer(containerName: string, regionId?: string): Promise<void> {
    const container = assertContainerName(containerName);
    const { baseUrl, token } = await this.authAndEndpoint(regionId);
    const response = await this.dispatch({
      method: 'PUT',
      url: `${baseUrl}/${encodeURIComponent(container)}`,
      headers: { 'X-Auth-Token': token },
      timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
      operation: 'ensureContainer',
      extraSecrets: [token],
    });
    void response.body?.cancel();
  }

  async putObjectStream(
    containerName: string,
    objectKey: string,
    data: OpenStackUploadStreamData,
    options: OpenStackSwiftPutOptions = {},
  ): Promise<{ etag?: string }> {
    const container = assertContainerName(containerName);
    const key = assertObjectKey(objectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const headers: Record<string, string> = {
      'X-Auth-Token': token,
      'Content-Type': options.contentType?.trim() || 'application/octet-stream',
      ...(options.contentLength !== undefined ? { 'Content-Length': String(options.contentLength) } : {}),
      ...(options.deleteAtEpochSec !== undefined ? { 'X-Delete-At': String(options.deleteAtEpochSec) } : {}),
    };
    if (options.metadata) {
      for (const [metaKey, metaVal] of Object.entries(options.metadata)) {
        const cleanKey = metaKey.replace(/[^A-Za-z0-9-]/g, '');
        if (cleanKey && metaVal !== undefined) {
          headers[`X-Object-Meta-${cleanKey}`] = String(metaVal).replace(/[\r\n]+/g, ' ').slice(0, 256);
        }
      }
    }

    const response = await this.dispatch({
      method: 'PUT',
      url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`,
      headers,
      body: data,
      timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS,
      abortSignal: options.abortSignal,
      operation: 'putObjectStream',
      extraSecrets: [token],
    });
    const etag = response.headers.get('etag')?.trim() || undefined;
    void response.body?.cancel();
    return { ...(etag ? { etag } : {}) };
  }

  async deleteObject(
    containerName: string,
    objectKey: string,
    options: { regionId?: string; ignoreNotFound?: boolean } = {},
  ): Promise<void> {
    const container = assertContainerName(containerName);
    const key = assertObjectKey(objectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    try {
      const response = await this.dispatch({
        method: 'DELETE',
        url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`,
        headers: { 'X-Auth-Token': token },
        timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
        operation: 'deleteObject',
        extraSecrets: [token],
      });
      void response.body?.cancel();
    } catch (error) {
      if (options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  async listObjects(
    containerName: string,
    options: { prefix?: string; limit?: number; regionId?: string } = {},
  ): Promise<OpenStackSwiftObject[]> {
    const container = assertContainerName(containerName);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const url = new URL(`${baseUrl}/${encodeURIComponent(container)}`);
    url.searchParams.set('format', 'json');
    if (options.prefix) url.searchParams.set('prefix', options.prefix);
    if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));

    try {
      const response = await this.dispatch({
        method: 'GET',
        url: url.toString(),
        headers: { 'X-Auth-Token': token, Accept: 'application/json' },
        timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
        operation: 'listObjects',
        extraSecrets: [token],
      });
      const text = await response.text();
      if (!text.trim()) return [];
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .filter((item) => typeof item.name === 'string' && item.name.length > 0)
        .map((item) => ({
          name: String(item.name),
          bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? item.bytes : 0,
          ...(typeof item.hash === 'string' ? { hash: item.hash } : {}),
          ...(typeof item.content_type === 'string' ? { contentType: item.content_type } : {}),
          ...(typeof item.last_modified === 'string' ? { lastModified: item.last_modified } : {}),
        }));
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) {
        return [];
      }
      throw error;
    }
  }

  async ensureAccountTempUrlKey(regionId?: string): Promise<string> {
    const targetRegion = (regionId ?? this.config.regionId ?? '').trim();
    const cacheKey = `${this.cacheKeyPrefix}:${targetRegion}`;
    const cached = tempUrlKeyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const { baseUrl, token } = await this.authAndEndpoint(regionId);
    const headRes = await this.dispatch({
      method: 'HEAD',
      url: baseUrl,
      headers: { 'X-Auth-Token': token },
      timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
      operation: 'headAccountTempUrlKey',
      extraSecrets: [token],
    });
    void headRes.body?.cancel();

    const existing =
      headRes.headers.get('x-account-meta-temp-url-key')?.trim() ||
      headRes.headers.get('x-account-meta-temp-url-key-2')?.trim();
    if (existing) {
      tempUrlKeyCache.set(cacheKey, { value: existing, expiresAt: Date.now() + TEMP_URL_KEY_CACHE_TTL_MS });
      return existing;
    }

    const generatedKey = process.env.OPENSTACK_SWIFT_TEMP_URL_KEY?.trim() || randomBytes(32).toString('hex');
    const postRes = await this.dispatch({
      method: 'POST',
      url: baseUrl,
      headers: {
        'X-Auth-Token': token,
        'X-Account-Meta-Temp-Url-Key': generatedKey,
      },
      timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
      operation: 'setAccountTempUrlKey',
      extraSecrets: [token, generatedKey],
    });
    void postRes.body?.cancel();

    tempUrlKeyCache.set(cacheKey, { value: generatedKey, expiresAt: Date.now() + TEMP_URL_KEY_CACHE_TTL_MS });
    return generatedKey;
  }

  generateTempUrl(input: OpenStackSwiftTempUrlInput): string {
    return generateSwiftTempUrl(input);
  }

  private async authAndEndpoint(regionId?: string): Promise<{ baseUrl: string; token: string }> {
    const session = await this.client.authenticate();
    const baseUrl = this.resolveObjectStoreEndpoint(session, regionId);
    if (!baseUrl) {
      throw new OpenStackRequestError({
        status: 404,
        code: 'OBJECT_STORE_ENDPOINT_NOT_FOUND',
        message: 'OpenStack Keystone catalog does not advertise an object-store (Swift) endpoint',
        service: 'object-store',
        operation: 'resolveEndpoint',
        retryable: false,
      });
    }
    return { baseUrl, token: session.token };
  }

  private async dispatch(input: {
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
    url: string;
    headers: Record<string, string>;
    body?: OpenStackUploadStreamData;
    timeoutMs: number;
    abortSignal?: AbortSignal;
    operation: string;
    extraSecrets: readonly string[];
  }): Promise<Response> {
    const secrets = [this.config.accessKeyId, this.config.accessKeySecret, ...input.extraSecrets];
    const useCustomTls =
      !this.config.fetchImpl &&
      input.url.startsWith('https://') &&
      (this.config.insecure === true || Boolean(this.config.caCert));

    let response: Response;
    try {
      if (useCustomTls) {
        response = await nodeTlsRequest({
          url: input.url,
          method: input.method,
          headers: input.headers,
          body: input.body,
          timeoutMs: input.timeoutMs,
          insecure: this.config.insecure === true,
          caCert: this.config.caCert,
        });
      } else {
        const fetchFn = this.config.fetchImpl ?? globalThis.fetch;
        let body: BodyInit | undefined;
        let needsDuplex = false;
        if (input.body !== undefined) {
          if (input.body instanceof Uint8Array || Buffer.isBuffer(input.body)) {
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
          headers: input.headers,
          body,
          redirect: 'error',
          signal,
          ...(needsDuplex ? { duplex: 'half' } : {}),
        };
        response = await fetchFn(input.url, init);
      }
    } catch (error) {
      throw new OpenStackRequestError({
        status: 0,
        code: 'SWIFT_NETWORK_OR_TIMEOUT',
        message: `OpenStack object-store:${input.operation} failed: ${sanitizeSwiftErrorSnippet(
          error instanceof Error ? error.message : String(error),
          secrets,
        )}`,
        service: 'object-store',
        operation: input.operation,
        retryable: true,
      });
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const snippet = sanitizeSwiftErrorSnippet(bodyText, secrets);
      throw new OpenStackRequestError({
        status: response.status,
        code: `HTTP_${response.status}`,
        message: `OpenStack object-store:${input.operation} failed (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`,
        service: 'object-store',
        operation: input.operation,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    return response;
  }
}

/**
 * Opens a true streaming download from Glance v2 `GET /v2/images/{id}/file`.
 * Never buffers the image body in memory or on local disk.
 */
export async function openGlanceImageDownloadStream(
  client: OpenStackClient,
  config: OpenStackClientConfig,
  imageId: string,
  options: { regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
): Promise<GlanceDownloadStream> {
  if (!imageId?.trim() || /[/\\?#\s]/.test(imageId)) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_IDENTIFIER',
      message: 'Invalid OpenStack imageId',
      service: 'image',
      operation: 'downloadImageDataStream',
      retryable: false,
    });
  }
  const session = await client.authenticate();
  const base = ensureVersionedBaseUrl(client.resolveEndpoint(session, 'image', options.regionId), 'v2');
  const url = `${base}/images/${encodeURIComponent(imageId)}/file`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS;
  const secrets = [config.accessKeyId, config.accessKeySecret, session.token];

  const useCustomTls =
    !config.fetchImpl &&
    url.startsWith('https://') &&
    (config.insecure === true || Boolean(config.caCert));

  if (useCustomTls) {
    return openNodeStreamingGet({
      url,
      headers: { 'X-Auth-Token': session.token },
      timeoutMs,
      insecure: config.insecure === true,
      caCert: config.caCert,
      abortSignal: options.abortSignal,
      secrets,
    });
  }

  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: { 'X-Auth-Token': session.token },
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
    throw new OpenStackRequestError({
      status: 0,
      code: 'GLANCE_DOWNLOAD_NETWORK_ERROR',
      message: `OpenStack image:downloadImageDataStream failed: ${sanitizeSwiftErrorSnippet(
        error instanceof Error ? error.message : String(error),
        secrets,
      )}`,
      service: 'image',
      operation: 'downloadImageDataStream',
      retryable: true,
    });
  }

  if (!response.ok) {
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
    const bodyText = await response.text().catch(() => '');
    throw new OpenStackRequestError({
      status: response.status,
      code: `HTTP_${response.status}`,
      message: `OpenStack image:downloadImageDataStream failed (HTTP ${response.status}): ${sanitizeSwiftErrorSnippet(bodyText, secrets)}`,
      service: 'image',
      operation: 'downloadImageDataStream',
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  const contentLengthRaw = response.headers.get('content-length');
  const parsedLength = contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim()) ? Number(contentLengthRaw.trim()) : undefined;
  const contentType = response.headers.get('content-type')?.trim() || 'application/octet-stream';

  const nodeStream = response.body
    ? Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream)
    : Readable.from([]);

  const cleanup = () => {
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
  };
  nodeStream.once('end', cleanup);
  nodeStream.once('close', cleanup);
  nodeStream.once('error', cleanup);

  return {
    stream: nodeStream,
    ...(parsedLength !== undefined && Number.isSafeInteger(parsedLength) ? { contentLength: parsedLength } : {}),
    contentType,
    abort: () => {
      cleanup();
      controller.abort();
      if (!nodeStream.destroyed) nodeStream.destroy();
    },
  };
}

function openNodeStreamingGet(input: {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  insecure: boolean;
  caCert?: string;
  abortSignal?: AbortSignal;
  secrets: readonly string[];
}): Promise<GlanceDownloadStream> {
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

  return new Promise<GlanceDownloadStream>((resolve, reject) => {
    let settled = false;
    const req = transport.request(
      parsed,
      {
        method: 'GET',
        headers: input.headers,
        agent,
        timeout: input.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            settled = true;
            agent?.destroy();
            const snippet = sanitizeSwiftErrorSnippet(Buffer.concat(chunks).toString('utf8'), input.secrets);
            reject(
              new OpenStackRequestError({
                status,
                code: `HTTP_${status}`,
                message: `OpenStack image:downloadImageDataStream failed (HTTP ${status})${snippet ? `: ${snippet}` : ''}`,
                service: 'image',
                operation: 'downloadImageDataStream',
                retryable: status >= 500 || status === 429,
              }),
            );
          });
          res.on('error', (err) => {
            if (!settled) {
              settled = true;
              agent?.destroy();
              reject(err);
            }
          });
          return;
        }

        settled = true;
        const clHeader = res.headers['content-length'];
        const parsedLength =
          typeof clHeader === 'string' && /^\d+$/.test(clHeader.trim()) ? Number(clHeader.trim()) : undefined;
        const ctHeader = res.headers['content-type'];
        const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader)?.trim() || 'application/octet-stream';

        const teardown = () => {
          input.abortSignal?.removeEventListener('abort', onAbort);
          agent?.destroy();
        };
        const onAbort = () => {
          res.destroy();
          req.destroy();
          teardown();
        };
        input.abortSignal?.addEventListener('abort', onAbort, { once: true });
        res.once('end', teardown);
        res.once('close', teardown);
        res.once('error', teardown);

        resolve({
          stream: res,
          ...(parsedLength !== undefined && Number.isSafeInteger(parsedLength) ? { contentLength: parsedLength } : {}),
          contentType,
          abort: onAbort,
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      if (!settled) {
        settled = true;
        agent?.destroy();
        reject(
          new OpenStackRequestError({
            status: 0,
            code: 'GLANCE_DOWNLOAD_TIMEOUT',
            message: 'OpenStack image:downloadImageDataStream timed out',
            service: 'image',
            operation: 'downloadImageDataStream',
            retryable: true,
          }),
        );
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        agent?.destroy();
        reject(
          new OpenStackRequestError({
            status: 0,
            code: 'GLANCE_DOWNLOAD_NETWORK_ERROR',
            message: `OpenStack image:downloadImageDataStream failed: ${sanitizeSwiftErrorSnippet(err.message, input.secrets)}`,
            service: 'image',
            operation: 'downloadImageDataStream',
            retryable: true,
          }),
        );
      }
    });
    req.end();
  });
}

/**
 * Fail-closed probe for workspace `capabilities.objectStorage`.
 * Never throws when Keystone is unreachable or credentials are incomplete.
 */
export async function probeOpenStackObjectStorage(
  config: OpenStackClientConfig,
  regionId?: string,
): Promise<boolean> {
  try {
    const swift = new OpenStackSwiftClient(config);
    return await swift.hasObjectStorage(regionId ?? config.regionId);
  } catch {
    return false;
  }
}
