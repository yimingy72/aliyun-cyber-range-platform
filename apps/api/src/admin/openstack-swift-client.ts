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

const OBJECT_STORAGE_POSITIVE_CACHE_TTL_MS = 60_000;
const OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS = 45_000;
const OBJECT_STORAGE_PROBE_TIMEOUT_MS = 2_500;
const TEMP_URL_KEY_CACHE_TTL_MS = 10 * 60_000;
const MAX_SWIFT_CACHE_ENTRIES = 256;
const DEFAULT_SWIFT_TIMEOUT_MS = 30_000;
const DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SWIFT_SLO_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB (< 5 GiB Swift ceiling)
const DEFAULT_SWIFT_SLO_SEGMENT_BYTES = 128 * 1024 * 1024; // 128 MiB
const OBJECT_STORE_SERVICE_TYPES = ['object-store', 'object-storage'] as const;

type CachedBoolean = { value: boolean; expiresAt: number };
type CachedString = { value: string; expiresAt: number };

const objectStorageCache = new Map<string, CachedBoolean>();
const tempUrlKeyCache = new Map<string, CachedString>();
const inFlightTempUrlKey = new Map<string, Promise<string>>();

function setBoundedCache<T extends { expiresAt: number }>(
  cache: Map<string, T>,
  key: string,
  entry: T,
): void {
  const now = Date.now();
  for (const [existingKey, existing] of cache.entries()) {
    if (existing.expiresAt <= now) {
      cache.delete(existingKey);
    }
  }
  cache.delete(key);
  while (cache.size >= MAX_SWIFT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}

export function clearOpenStackObjectStorageCache(): void {
  objectStorageCache.clear();
}

export function clearOpenStackTempUrlKeyCache(): void {
  tempUrlKeyCache.clear();
  inFlightTempUrlKey.clear();
}

export type OpenStackSwiftObject = {
  name: string;
  bytes: number;
  hash?: string;
  contentType?: string;
  lastModified?: string;
};

export type OpenStackSwiftSloSegment = {
  path: string;
  etag: string;
  sizeBytes: number;
};

export type OpenStackSwiftPutOptions = {
  regionId?: string;
  contentType?: string;
  contentLength?: number;
  deleteAtEpochSec?: number;
  metadata?: Record<string, string>;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** Threshold above which `putObjectStream` automatically switches to Swift SLO multipart segments. */
  sloThresholdBytes?: number;
  /** Segment size when splitting an object into Swift SLO segments. */
  sloSegmentBytes?: number;
};

export type OpenStackSwiftTempUrlInput = {
  endpointUrl: string;
  container: string;
  objectKey: string;
  tempUrlKey: string;
  method?: 'GET' | 'HEAD' | 'PUT';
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

function buildSwiftCachePrefix(config: OpenStackClientConfig): string {
  return hashKey(
    JSON.stringify([
      normalizeOpenStackAuthUrl(config.authUrl),
      config.authType,
      config.accessKeyId,
      config.projectId ?? '',
      config.projectName ?? '',
      config.userDomainName ?? '',
      config.projectDomainName ?? '',
      config.endpointInterface ?? '',
      config.endpointOverrides?.objectStore?.trim() ?? '',
      config.insecure === true,
      config.caCert ? hashKey(config.caCert) : '',
    ]),
  );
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

export function assertSwiftObjectKey(objectKey: string): string {
  const trimmed = objectKey.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 1024 || /[\\\r\n\0]/.test(trimmed)) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_SWIFT_OBJECT_KEY',
      message: 'Invalid OpenStack Swift object key',
      service: 'object-store',
      operation: 'validateObjectKey',
      retryable: false,
    });
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new OpenStackRequestError({
      status: 400,
      code: 'INVALID_SWIFT_OBJECT_KEY',
      message: 'Invalid OpenStack Swift object key path segments',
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

async function* iterateUploadData(data: OpenStackUploadStreamData): AsyncGenerator<Buffer> {
  if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
    yield Buffer.from(data);
    return;
  }
  if (isReadableStream(data)) {
    const reader = data.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield Buffer.from(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of data) {
    if (chunk && chunk.byteLength > 0) {
      yield Buffer.from(chunk);
    }
  }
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

function readSloThresholdBytes(override?: number): number {
  if (typeof override === 'number' && Number.isSafeInteger(override) && override > 0) {
    return override;
  }
  const envVal = Number(process.env.OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES);
  return Number.isSafeInteger(envVal) && envVal > 0 ? envVal : DEFAULT_SWIFT_SLO_THRESHOLD_BYTES;
}

function readSloSegmentBytes(override?: number): number {
  if (typeof override === 'number' && Number.isSafeInteger(override) && override > 0) {
    return override;
  }
  const envVal = Number(process.env.OPENSTACK_SWIFT_SLO_SEGMENT_BYTES);
  return Number.isSafeInteger(envVal) && envVal > 0 ? envVal : DEFAULT_SWIFT_SLO_SEGMENT_BYTES;
}

/**
 * Generates an OpenStack Swift TempURL v1 signed with HMAC-SHA256.
 * Per OpenStack Swift TempURL spec:
 *   - HMAC payload is `${method}\n${expiresAtEpochSec}\n${rawUnencodedPathInfo}`
 *     (UTF-8 decoded PATH_INFO starting at `/v1/<account>/<container>/<object>`, without query string)
 *   - Request URL pathname is properly percent-encoded per segment
 *   - Download attachment filename query param is `filename`
 */
export function generateSwiftTempUrl(input: OpenStackSwiftTempUrlInput): string {
  const method = input.method ?? 'GET';
  const container = assertContainerName(input.container);
  const objectKey = assertSwiftObjectKey(input.objectKey);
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

  const encodedBasePath = endpointParsed.pathname.replace(/\/+$/, '');
  const rawBasePath = decodeURIComponent(encodedBasePath);
  // Swift middleware computes HMAC over un-encoded WSGI PATH_INFO:
  const rawPathInfo = `${rawBasePath}/${container}/${objectKey}`;
  const hmacPayload = `${method}\n${input.expiresAtEpochSec}\n${rawPathInfo}`;
  const signature = createHmac('sha256', input.tempUrlKey).update(hmacPayload, 'utf8').digest('hex');

  const encodedObjectPath = `${encodedBasePath}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(objectKey)}`;
  let finalOrigin = endpointParsed.origin;
  let finalPathname = encodedObjectPath;
  if (input.publicBaseUrl?.trim()) {
    const publicBase = new URL(normalizeOpenStackAuthUrl(input.publicBaseUrl));
    const publicPrefix = publicBase.pathname.replace(/\/+$/, '');
    finalOrigin = publicBase.origin;
    finalPathname =
      publicPrefix && !encodedObjectPath.startsWith(`${publicPrefix}/`) && encodedObjectPath !== publicPrefix
        ? `${publicPrefix}${encodedObjectPath}`
        : encodedObjectPath;
  }

  const signedUrl = new URL(finalOrigin);
  signedUrl.pathname = finalPathname;
  signedUrl.searchParams.set('temp_url_sig', signature);
  signedUrl.searchParams.set('temp_url_expires', String(input.expiresAtEpochSec));
  if (input.filename?.trim()) {
    signedUrl.searchParams.set('filename', sanitizeDownloadFilename(input.filename));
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
    this.cacheKeyPrefix = buildSwiftCachePrefix(config);
  }

  /**
   * Resolves the Swift `object-store` endpoint from a Keystone v3 auth session catalog.
   * Returns `null` when Swift is not deployed in the cluster/region.
   */
  resolveObjectStoreEndpoint(session: OpenStackAuthSession, regionId?: string): string | null {
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const overrideUrl = this.config.endpointOverrides?.objectStore?.trim();
    if (overrideUrl) {
      const parsed = validateEndpointUrl(overrideUrl);
      if (parsed && (!authIsHttps || explicitInternal || parsed.protocol === 'https:')) {
        return overrideUrl.replace(/\/+$/, '');
      }
      return null;
    }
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
    setBoundedCache(objectStorageCache, cacheKey, {
      value: available,
      expiresAt: Date.now() + (available ? OBJECT_STORAGE_POSITIVE_CACHE_TTL_MS : OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS),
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

  /**
   * Streams an object to Swift. Automatically upgrades to Swift Static Large Object (SLO)
   * multipart segments when `contentLength > sloThresholdBytes` (or when an unknown-length
   * stream exceeds `sloThresholdBytes`), eliminating Swift's 5 GiB single-object ceiling.
   */
  async putObjectStream(
    containerName: string,
    objectKey: string,
    data: OpenStackUploadStreamData,
    options: OpenStackSwiftPutOptions = {},
  ): Promise<{ etag?: string; isSlo?: boolean; segmentCount?: number }> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
    const sloThreshold = readSloThresholdBytes(options.sloThresholdBytes);
    const sloSegmentSize = readSloSegmentBytes(options.sloSegmentBytes);

    if (options.contentLength !== undefined && options.contentLength <= sloThreshold) {
      return this.putSingleObject(container, key, data, options);
    }

    if (options.contentLength !== undefined && options.contentLength > sloThreshold) {
      return this.putSloFromStream(container, key, data, sloSegmentSize, options);
    }

    // Unknown length: buffer at most one segment so streams exceeding the threshold still switch to SLO.
    if (sloSegmentSize <= sloThreshold) {
      return this.putSloOrSingleUnknownLength(container, key, data, sloThreshold, sloSegmentSize, options);
    }

    return this.putSingleObject(container, key, data, options);
  }

  private async putSingleObject(
    container: string,
    key: string,
    data: OpenStackUploadStreamData,
    options: OpenStackSwiftPutOptions,
  ): Promise<{ etag?: string; isSlo?: false }> {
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
    const etag = response.headers.get('etag')?.trim().replace(/^"|"$/g, '') || undefined;
    void response.body?.cancel();
    return { ...(etag ? { etag } : {}), isSlo: false };
  }

  private async putSloOrSingleUnknownLength(
    container: string,
    key: string,
    data: OpenStackUploadStreamData,
    sloThreshold: number,
    sloSegmentSize: number,
    options: OpenStackSwiftPutOptions,
  ): Promise<{ etag?: string; isSlo?: boolean; segmentCount?: number }> {
    // Accumulate at most `sloSegmentSize` per segment; if total <= sloThreshold and fits in first buffer,
    // send as single object, otherwise seamlessly upload segments + SLO manifest.
    const uploadedSegmentKeys: string[] = [];
    const segments: OpenStackSwiftSloSegment[] = [];
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let totalBytes = 0;
    let switchedToSlo = false;

    const flushSegment = async (buf: Buffer) => {
      const partNo = String(segments.length + 1).padStart(6, '0');
      const segmentKey = `${key}.segments/${partNo}`;
      // Record before PUT so abort/timeout races still clean up a segment Swift may have persisted.
      uploadedSegmentKeys.push(segmentKey);
      const res = await this.putSingleObject(container, segmentKey, buf, {
        regionId: options.regionId,
        contentType: 'application/octet-stream',
        contentLength: buf.length,
        deleteAtEpochSec: options.deleteAtEpochSec,
        timeoutMs: options.timeoutMs,
        abortSignal: options.abortSignal,
      });
      const etag = res.etag || createHash('md5').update(buf).digest('hex');
      segments.push({
        path: `/${container}/${segmentKey}`,
        etag,
        sizeBytes: buf.length,
      });
    };

    try {
      for await (const chunk of iterateUploadData(data)) {
        if (options.abortSignal?.aborted) {
          throw new Error('Swift SLO upload aborted');
        }
        let offset = 0;
        while (offset < chunk.length) {
          const space = sloSegmentSize - pendingBytes;
          const sliceEnd = Math.min(chunk.length, offset + space);
          pendingChunks.push(chunk.subarray(offset, sliceEnd));
          pendingBytes += sliceEnd - offset;
          totalBytes += sliceEnd - offset;
          offset = sliceEnd;

          if (pendingBytes >= sloSegmentSize && (switchedToSlo || totalBytes > sloThreshold || offset < chunk.length)) {
            switchedToSlo = true;
            const fullSegment = Buffer.concat(pendingChunks, pendingBytes);
            pendingChunks = [];
            pendingBytes = 0;
            await flushSegment(fullSegment);
          }
        }
      }

      if (!switchedToSlo) {
        const body = pendingBytes > 0 ? Buffer.concat(pendingChunks, pendingBytes) : Buffer.alloc(0);
        return this.putSingleObject(container, key, body, { ...options, contentLength: body.length });
      }

      if (pendingBytes > 0) {
        const tail = Buffer.concat(pendingChunks, pendingBytes);
        await flushSegment(tail);
      }

      const manifestRes = await this.putSloManifest(container, key, segments, {
        regionId: options.regionId,
        contentType: options.contentType,
        deleteAtEpochSec: options.deleteAtEpochSec,
        metadata: options.metadata,
        timeoutMs: options.timeoutMs,
        abortSignal: options.abortSignal,
      });
      return { ...manifestRes, isSlo: true, segmentCount: segments.length };
    } catch (error) {
      for (const segKey of uploadedSegmentKeys) {
        await this.deleteObject(container, segKey, { regionId: options.regionId, ignoreNotFound: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async putSloFromStream(
    container: string,
    key: string,
    data: OpenStackUploadStreamData,
    sloSegmentSize: number,
    options: OpenStackSwiftPutOptions,
  ): Promise<{ etag?: string; isSlo: true; segmentCount: number }> {
    const uploadedSegmentKeys: string[] = [];
    const segments: OpenStackSwiftSloSegment[] = [];
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    const flushSegment = async (buf: Buffer) => {
      const partNo = String(segments.length + 1).padStart(6, '0');
      const segmentKey = `${key}.segments/${partNo}`;
      // Record before PUT so abort/timeout races still clean up a segment Swift may have persisted.
      uploadedSegmentKeys.push(segmentKey);
      const res = await this.putSingleObject(container, segmentKey, buf, {
        regionId: options.regionId,
        contentType: 'application/octet-stream',
        contentLength: buf.length,
        deleteAtEpochSec: options.deleteAtEpochSec,
        timeoutMs: options.timeoutMs,
        abortSignal: options.abortSignal,
      });
      const etag = res.etag || createHash('md5').update(buf).digest('hex');
      segments.push({
        path: `/${container}/${segmentKey}`,
        etag,
        sizeBytes: buf.length,
      });
    };

    try {
      for await (const chunk of iterateUploadData(data)) {
        if (options.abortSignal?.aborted) {
          throw new Error('Swift SLO upload aborted');
        }
        let offset = 0;
        while (offset < chunk.length) {
          const space = sloSegmentSize - pendingBytes;
          const sliceEnd = Math.min(chunk.length, offset + space);
          pendingChunks.push(chunk.subarray(offset, sliceEnd));
          pendingBytes += sliceEnd - offset;
          offset = sliceEnd;
          if (pendingBytes >= sloSegmentSize) {
            const fullSegment = Buffer.concat(pendingChunks, pendingBytes);
            pendingChunks = [];
            pendingBytes = 0;
            await flushSegment(fullSegment);
          }
        }
      }
      if (pendingBytes > 0) {
        const tail = Buffer.concat(pendingChunks, pendingBytes);
        await flushSegment(tail);
      }
      const manifestRes = await this.putSloManifest(container, key, segments, {
        regionId: options.regionId,
        contentType: options.contentType,
        deleteAtEpochSec: options.deleteAtEpochSec,
        metadata: options.metadata,
        timeoutMs: options.timeoutMs,
        abortSignal: options.abortSignal,
      });
      return { ...manifestRes, isSlo: true, segmentCount: segments.length };
    } catch (error) {
      for (const segKey of uploadedSegmentKeys) {
        await this.deleteObject(container, segKey, { regionId: options.regionId, ignoreNotFound: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Commits a Swift Static Large Object (SLO) manifest (`PUT ?multipart-manifest=put`).
   */
  async putSloManifest(
    containerName: string,
    manifestObjectKey: string,
    segments: readonly OpenStackSwiftSloSegment[],
    options: {
      regionId?: string;
      contentType?: string;
      deleteAtEpochSec?: number;
      metadata?: Record<string, string>;
      timeoutMs?: number;
      abortSignal?: AbortSignal;
    } = {},
  ): Promise<{ etag?: string }> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(manifestObjectKey);
    if (!segments.length) {
      throw new OpenStackRequestError({
        status: 400,
        code: 'EMPTY_SLO_MANIFEST',
        message: 'Swift SLO manifest requires at least one segment',
        service: 'object-store',
        operation: 'putSloManifest',
        retryable: false,
      });
    }
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const payload = Buffer.from(
      JSON.stringify(
        segments.map((seg) => ({
          path: seg.path.startsWith('/') ? seg.path : `/${seg.path}`,
          etag: seg.etag.replace(/^"|"$/g, ''),
          size_bytes: seg.sizeBytes,
        })),
      ),
      'utf8',
    );
    const headers: Record<string, string> = {
      'X-Auth-Token': token,
      'Content-Type': options.contentType?.trim() || 'application/octet-stream',
      'Content-Length': String(payload.length),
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

    const url = `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}?multipart-manifest=put`;
    const response = await this.dispatch({
      method: 'PUT',
      url,
      headers,
      body: payload,
      timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TIMEOUT_MS,
      abortSignal: options.abortSignal,
      operation: 'putSloManifest',
      extraSecrets: [token],
    });
    const etag = response.headers.get('etag')?.trim().replace(/^"|"$/g, '') || undefined;
    void response.body?.cancel();
    return { ...(etag ? { etag } : {}) };
  }

  /**
   * Deletes a Swift SLO manifest AND all its backing segments atomically (`DELETE ?multipart-manifest=delete`),
   * inspecting Swift's HTTP 200 bulk-delete JSON/text payload and falling back cleanly when the target
   * is a regular single object (`400 Bad Request` / `Not an SLO manifest`) or already 404.
   */
  async deleteSloObject(
    containerName: string,
    manifestObjectKey: string,
    options: { regionId?: string; ignoreNotFound?: boolean } = {},
  ): Promise<void> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(manifestObjectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    try {
      const response = await this.dispatch({
        method: 'DELETE',
        url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}?multipart-manifest=delete`,
        headers: {
          'X-Auth-Token': token,
          Accept: 'application/json',
        },
        timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
        operation: 'deleteSloObject',
        extraSecrets: [token],
      });
      const rawBody = await response.text().catch(() => '');
      const trimmed = rawBody.trim();
      if (!trimmed) {
        return;
      }

      let responseStatus = '';
      let responseBody = '';
      let numberDeleted: number | undefined;
      let numberNotFound: number | undefined;
      const errorEntries: string[] = [];

      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof parsed['Response Status'] === 'string') {
            responseStatus = parsed['Response Status'].trim();
          }
          if (typeof parsed['Response Body'] === 'string') {
            responseBody = parsed['Response Body'].trim();
          }
          if (typeof parsed['Number Deleted'] === 'number') {
            numberDeleted = parsed['Number Deleted'];
          }
          if (typeof parsed['Number Not Found'] === 'number') {
            numberNotFound = parsed['Number Not Found'];
          }
          if (Array.isArray(parsed.Errors)) {
            for (const entry of parsed.Errors) {
              if (Array.isArray(entry)) {
                errorEntries.push(entry.map((item) => String(item ?? '')).join(': '));
              } else if (entry !== undefined && entry !== null) {
                errorEntries.push(String(entry));
              }
            }
          }
        } catch {
          responseBody = trimmed;
        }
      } else {
        const statusMatch = /^Response Status:\s*(.+)$/mi.exec(trimmed);
        if (statusMatch?.[1]) {
          responseStatus = statusMatch[1].trim();
        }
        responseBody = trimmed;
      }

      const statusCode = Number(/^(\d{3})\b/.exec(responseStatus)?.[1]);
      const combined = [responseStatus, responseBody, ...errorEntries].filter(Boolean).join(' | ');

      if (statusCode === 400 || /not an slo manifest/i.test(combined)) {
        await this.deleteObject(container, key, options);
        return;
      }

      const non404Errors = errorEntries.filter((entry) => !/\b404\b|not found/i.test(entry));
      const isPureNotFound =
        statusCode === 404 ||
        (numberNotFound !== undefined && numberNotFound > 0 && (numberDeleted ?? 0) === 0 && non404Errors.length === 0);

      if (isPureNotFound) {
        if (options.ignoreNotFound) {
          return;
        }
        throw new OpenStackRequestError({
          status: 404,
          code: 'SWIFT_OBJECT_NOT_FOUND',
          message: `Swift object ${container}/${key} not found`,
          service: 'object-store',
          operation: 'deleteSloObject',
          retryable: false,
        });
      }

      const hasFailureStatus = Number.isFinite(statusCode) && statusCode >= 400;
      const relevantErrors = options.ignoreNotFound ? non404Errors : errorEntries;
      if (hasFailureStatus || relevantErrors.length > 0) {
        const resolvedStatus = hasFailureStatus ? statusCode : 502;
        throw new OpenStackRequestError({
          status: resolvedStatus,
          code: 'SWIFT_SLO_DELETE_FAILED',
          message: `Swift SLO bulk delete failed (${responseStatus || resolvedStatus}): ${relevantErrors.join('; ') || responseBody || 'unknown error'}`.slice(0, 512),
          service: 'object-store',
          operation: 'deleteSloObject',
          retryable: resolvedStatus >= 500 || resolvedStatus === 429,
        });
      }
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 400) {
        // Not a manifest (plain single object, e.g. Ceph RGW) -> delete normally
        await this.deleteObject(container, key, options);
        return;
      }
      if (options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  /**
   * Opens a zero-buffer streaming download from Swift (works transparently for both
   * regular objects and SLO manifests).
   */
  async openObjectDownloadStream(
    containerName: string,
    objectKey: string,
    options: { regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
  ): Promise<GlanceDownloadStream> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const url = `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS;
    const secrets = [this.config.accessKeyId, this.config.accessKeySecret, token];
    const useCustomTls =
      !this.config.fetchImpl &&
      url.startsWith('https://') &&
      (this.config.insecure === true || Boolean(this.config.caCert));

    if (useCustomTls) {
      return openNodeStreamingGet({
        url,
        headers: { 'X-Auth-Token': token },
        timeoutMs,
        insecure: this.config.insecure === true,
        caCert: this.config.caCert,
        abortSignal: options.abortSignal,
        secrets,
        service: 'object-store',
        operation: 'openObjectDownloadStream',
      });
    }

    return openFetchStreamingGet({
      fetchFn: this.config.fetchImpl ?? globalThis.fetch,
      url,
      headers: { 'X-Auth-Token': token },
      timeoutMs,
      abortSignal: options.abortSignal,
      secrets,
      service: 'object-store',
      operation: 'openObjectDownloadStream',
    });
  }

  async deleteObject(
    containerName: string,
    objectKey: string,
    options: { regionId?: string; ignoreNotFound?: boolean } = {},
  ): Promise<void> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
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
    const maxPages = 100;
    const requestedLimit =
      options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : undefined;
    const results: OpenStackSwiftObject[] = [];
    const seen = new Set<string>();
    let marker = '';

    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(`${baseUrl}/${encodeURIComponent(container)}`);
      url.searchParams.set('format', 'json');
      if (options.prefix) url.searchParams.set('prefix', options.prefix);
      if (requestedLimit !== undefined) url.searchParams.set('limit', String(requestedLimit));
      if (marker) url.searchParams.set('marker', marker);

      let parsed: unknown;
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
        if (!text.trim()) break;
        parsed = JSON.parse(text);
      } catch (error) {
        if (error instanceof OpenStackRequestError && error.status === 404) {
          return results;
        }
        throw error;
      }

      if (!Array.isArray(parsed) || parsed.length === 0) break;

      const pageItems = parsed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .filter((item) => typeof item.name === 'string' && item.name.length > 0)
        .map((item) => ({
          name: String(item.name),
          bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? item.bytes : 0,
          ...(typeof item.hash === 'string' ? { hash: item.hash } : {}),
          ...(typeof item.content_type === 'string' ? { contentType: item.content_type } : {}),
          ...(typeof item.last_modified === 'string' ? { lastModified: item.last_modified } : {}),
        }));

      if (pageItems.length === 0) break;

      let addedOnPage = 0;
      for (const item of pageItems) {
        if (seen.has(item.name)) continue;
        seen.add(item.name);
        results.push(item);
        addedOnPage += 1;
      }

      const lastName = pageItems[pageItems.length - 1].name;
      if (addedOnPage === 0 || !lastName || lastName === marker) break;
      if (requestedLimit !== undefined && pageItems.length < requestedLimit) break;
      marker = lastName;
    }

    return results;
  }

  /**
   * Resolves or initializes the Swift account `X-Account-Meta-Temp-Url-Key`.
   * Uses in-process single-flight deduplication so concurrent first-time requests
   * never overwrite each other's generated key.
   */
  async ensureAccountTempUrlKey(regionId?: string): Promise<string> {
    const targetRegion = (regionId ?? this.config.regionId ?? '').trim();
    const cacheKey = `${this.cacheKeyPrefix}:${targetRegion}`;
    const cached = tempUrlKeyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const pending = inFlightTempUrlKey.get(cacheKey);
    if (pending) {
      return pending;
    }

    const work = (async (): Promise<string> => {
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
        setBoundedCache(tempUrlKeyCache, cacheKey, {
          value: existing,
          expiresAt: Date.now() + TEMP_URL_KEY_CACHE_TTL_MS,
        });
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

      setBoundedCache(tempUrlKeyCache, cacheKey, {
        value: generatedKey,
        expiresAt: Date.now() + TEMP_URL_KEY_CACHE_TTL_MS,
      });
      return generatedKey;
    })().finally(() => {
      if (inFlightTempUrlKey.get(cacheKey) === work) {
        inFlightTempUrlKey.delete(cacheKey);
      }
    });

    inFlightTempUrlKey.set(cacheKey, work);
    return work;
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
          abortSignal: input.abortSignal,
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
      const aborted = Boolean(input.abortSignal?.aborted);
      throw new OpenStackRequestError({
        status: 0,
        code: aborted ? 'SWIFT_REQUEST_ABORTED' : 'SWIFT_NETWORK_OR_TIMEOUT',
        message: `OpenStack object-store:${input.operation} failed: ${sanitizeSwiftErrorSnippet(
          error instanceof Error ? error.message : String(error),
          secrets,
        )}`,
        service: 'object-store',
        operation: input.operation,
        retryable: !aborted,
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
      service: 'image',
      operation: 'downloadImageDataStream',
    });
  }

  return openFetchStreamingGet({
    fetchFn: config.fetchImpl ?? globalThis.fetch,
    url,
    headers: { 'X-Auth-Token': session.token },
    timeoutMs,
    abortSignal: options.abortSignal,
    secrets,
    service: 'image',
    operation: 'downloadImageDataStream',
  });
}

async function openFetchStreamingGet(input: {
  fetchFn: typeof fetch;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  secrets: readonly string[];
  service: string;
  operation: string;
}): Promise<GlanceDownloadStream> {
  if (input.abortSignal?.aborted) {
    throw new OpenStackRequestError({
      status: 0,
      code: 'DOWNLOAD_ABORTED',
      message: `OpenStack ${input.service}:${input.operation} aborted`,
      service: input.service,
      operation: input.operation,
      retryable: false,
    });
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  input.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  timer.unref?.();

  let response: Response;
  try {
    response = await input.fetchFn(input.url, {
      method: 'GET',
      headers: input.headers,
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener('abort', onExternalAbort);
    throw new OpenStackRequestError({
      status: 0,
      code: input.abortSignal?.aborted ? 'DOWNLOAD_ABORTED' : 'GLANCE_DOWNLOAD_NETWORK_ERROR',
      message: `OpenStack ${input.service}:${input.operation} failed: ${sanitizeSwiftErrorSnippet(
        error instanceof Error ? error.message : String(error),
        input.secrets,
      )}`,
      service: input.service,
      operation: input.operation,
      retryable: !input.abortSignal?.aborted,
    });
  }

  if (!response.ok) {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener('abort', onExternalAbort);
    const bodyText = await response.text().catch(() => '');
    throw new OpenStackRequestError({
      status: response.status,
      code: `HTTP_${response.status}`,
      message: `OpenStack ${input.service}:${input.operation} failed (HTTP ${response.status}): ${sanitizeSwiftErrorSnippet(bodyText, input.secrets)}`,
      service: input.service,
      operation: input.operation,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  const contentLengthRaw = response.headers.get('content-length');
  const parsedLength =
    contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim()) ? Number(contentLengthRaw.trim()) : undefined;
  const contentType = response.headers.get('content-type')?.trim() || 'application/octet-stream';

  const nodeStream = response.body
    ? Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream)
    : Readable.from([]);

  const cleanup = () => {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener('abort', onExternalAbort);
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
  service: string;
  operation: string;
}): Promise<GlanceDownloadStream> {
  if (input.abortSignal?.aborted) {
    return Promise.reject(
      new OpenStackRequestError({
        status: 0,
        code: 'DOWNLOAD_ABORTED',
        message: `OpenStack ${input.service}:${input.operation} aborted`,
        service: input.service,
        operation: input.operation,
        retryable: false,
      }),
    );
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

  return new Promise<GlanceDownloadStream>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let req: http.ClientRequest | null = null;

    const removeAbortListener = () => {
      input.abortSignal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      removeAbortListener();
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      if (req && !req.destroyed) req.destroy();
      agent?.destroy();
      if (!settled) {
        settled = true;
        reject(
          new OpenStackRequestError({
            status: 0,
            code: 'DOWNLOAD_ABORTED',
            message: `OpenStack ${input.service}:${input.operation} aborted`,
            service: input.service,
            operation: input.operation,
            retryable: false,
          }),
        );
      }
    };

    input.abortSignal?.addEventListener('abort', onAbort, { once: true });

    req = transport.request(
      parsed,
      {
        method: 'GET',
        headers: input.headers,
        agent,
        timeout: input.timeoutMs,
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 500;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            removeAbortListener();
            agent?.destroy();
            const snippet = sanitizeSwiftErrorSnippet(Buffer.concat(chunks).toString('utf8'), input.secrets);
            reject(
              new OpenStackRequestError({
                status,
                code: `HTTP_${status}`,
                message: `OpenStack ${input.service}:${input.operation} failed (HTTP ${status})${snippet ? `: ${snippet}` : ''}`,
                service: input.service,
                operation: input.operation,
                retryable: status >= 500 || status === 429,
              }),
            );
          });
          res.on('error', (err) => {
            if (!settled) {
              settled = true;
              removeAbortListener();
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
          removeAbortListener();
          agent?.destroy();
        };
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
      req?.destroy();
      if (!settled) {
        settled = true;
        removeAbortListener();
        agent?.destroy();
        reject(
          new OpenStackRequestError({
            status: 0,
            code: 'GLANCE_DOWNLOAD_TIMEOUT',
            message: `OpenStack ${input.service}:${input.operation} timed out`,
            service: input.service,
            operation: input.operation,
            retryable: true,
          }),
        );
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        removeAbortListener();
        agent?.destroy();
        reject(
          new OpenStackRequestError({
            status: 0,
            code: 'GLANCE_DOWNLOAD_NETWORK_ERROR',
            message: `OpenStack ${input.service}:${input.operation} failed: ${sanitizeSwiftErrorSnippet(err.message, input.secrets)}`,
            service: input.service,
            operation: input.operation,
            retryable: true,
          }),
        );
      }
    });
    req.end();
  });
}

/**
 * Fail-closed, short-timeout, negative-cached probe for workspace `capabilities.objectStorage`.
 * Never blocks `/admin/cloud-workspaces` for 15s when Keystone is offline.
 */
export async function probeOpenStackObjectStorage(
  config: OpenStackClientConfig,
  regionId?: string,
): Promise<boolean> {
  const targetRegion = (regionId ?? config.regionId ?? '').trim();
  let cacheKey: string;
  try {
    cacheKey = `${buildSwiftCachePrefix(config)}:${targetRegion}`;
  } catch {
    return false;
  }
  const cached = objectStorageCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  try {
    const fastConfig: OpenStackClientConfig = {
      ...config,
      timeoutMs: Math.min(config.timeoutMs ?? OBJECT_STORAGE_PROBE_TIMEOUT_MS, OBJECT_STORAGE_PROBE_TIMEOUT_MS),
      maxRetries: 0,
    };
    const swift = new OpenStackSwiftClient(fastConfig);
    return await swift.hasObjectStorage(targetRegion || undefined);
  } catch {
    setBoundedCache(objectStorageCache, cacheKey, {
      value: false,
      expiresAt: Date.now() + OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS,
    });
    return false;
  }
}
