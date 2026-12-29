import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';

import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import {
  BoundedTtlCache, dispatchOpenStackHttp, ensureVersionedBaseUrl, hashOpenStackKey as hashKey,
  isReadableStream, sanitizeOpenStackErrorSnippet, validateOpenStackEndpointUrl as validateEndpointUrl,
} from './openstack-transport';
import {
  normalizeOpenStackAuthUrl, type OpenStackAuthSession, type OpenStackClientConfig, type OpenStackUploadStreamData,
} from './openstack-types';

const OBJECT_STORAGE_POSITIVE_CACHE_TTL_MS = 60_000;
const OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS = 45_000;
const OBJECT_STORAGE_PROBE_TIMEOUT_MS = 2_500;
const TEMP_URL_KEY_CACHE_TTL_MS = 10 * 60_000;
const MAX_SWIFT_CACHE_ENTRIES = 256;
const DEFAULT_SWIFT_TIMEOUT_MS = 30_000;
const DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SWIFT_SLO_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_SWIFT_SLO_SEGMENT_BYTES = 128 * 1024 * 1024;
const OBJECT_STORE_SERVICE_TYPES = ['object-store', 'object-storage'] as const;

const objectStorageCache = new BoundedTtlCache<boolean>(MAX_SWIFT_CACHE_ENTRIES);
const tempUrlKeyCache = new BoundedTtlCache<string>(MAX_SWIFT_CACHE_ENTRIES);
const inFlightTempUrlKey = new Map<string, Promise<string>>();

export const clearOpenStackObjectStorageCache = (): void => objectStorageCache.clear();
export const clearOpenStackTempUrlKeyCache = (): void => { tempUrlKeyCache.clear(); inFlightTempUrlKey.clear(); };

export type OpenStackSwiftObject = { name: string; bytes: number; hash?: string; contentType?: string; lastModified?: string };
export type OpenStackSwiftSloSegment = { path: string; etag: string; sizeBytes: number };
export type OpenStackSwiftPutOptions = {
  regionId?: string; contentType?: string; contentLength?: number; deleteAtEpochSec?: number;
  metadata?: Record<string, string>; timeoutMs?: number; abortSignal?: AbortSignal;
  sloThresholdBytes?: number; sloSegmentBytes?: number;
};
export type OpenStackSwiftTempUrlInput = {
  endpointUrl: string; container: string; objectKey: string; tempUrlKey: string;
  method?: 'GET' | 'HEAD' | 'PUT'; expiresAtEpochSec: number; filename?: string; publicBaseUrl?: string;
};
export type GlanceDownloadStream = { stream: Readable; contentLength?: number; contentType: string; abort: () => void };

type SwiftMetadataHeadersOptions = { contentType?: string; contentLength?: number; deleteAtEpochSec?: number; metadata?: Record<string, string> };

const swiftError = (status: number, code: string, message: string, operation: string, retryable = false, service = 'object-store') =>
  new OpenStackRequestError({ status, code, message, service, operation, retryable });

const encodeSwiftObjectKey = (objectKey: string) =>
  objectKey.replace(/^\/+/, '').split('/').map((s) => encodeURIComponent(s)).join('/');

const buildSwiftCachePrefix = (config: OpenStackClientConfig) =>
  hashKey(JSON.stringify([
    normalizeOpenStackAuthUrl(config.authUrl), config.authType, config.accessKeyId,
    config.projectId ?? '', config.projectName ?? '', config.userDomainName ?? '', config.projectDomainName ?? '',
    config.endpointInterface ?? '', config.endpointOverrides?.objectStore?.trim() ?? '',
    config.insecure === true, config.caCert ? hashKey(config.caCert) : '',
  ]));

function assertContainerName(container: string): string {
  const trimmed = container.trim();
  if (!trimmed || trimmed.length > 256 || /[/\\?#\r\n\t\s]/.test(trimmed)) {
    throw swiftError(400, 'INVALID_SWIFT_CONTAINER', 'Invalid OpenStack Swift container name', 'validateContainer');
  }
  return trimmed;
}

export function assertSwiftObjectKey(objectKey: string): string {
  const trimmed = objectKey.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 1024 || /[\\\r\n\0]/.test(trimmed)) {
    throw swiftError(400, 'INVALID_SWIFT_OBJECT_KEY', 'Invalid OpenStack Swift object key', 'validateObjectKey');
  }
  if (trimmed.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw swiftError(400, 'INVALID_SWIFT_OBJECT_KEY', 'Invalid OpenStack Swift object key path segments', 'validateObjectKey');
  }
  return trimmed;
}

export function sanitizeDownloadFilename(raw: string): string {
  const cleaned = raw.trim().replace(/["\\\r\n/]/g, '_').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+/, '');
  return (cleaned || 'image-export.bin').slice(0, 180);
}

function readPositiveIntSetting(override: number | undefined, envKey: string, fallback: number): number {
  if (typeof override === 'number' && Number.isSafeInteger(override) && override > 0) return override;
  const envVal = Number(process.env[envKey]);
  return Number.isSafeInteger(envVal) && envVal > 0 ? envVal : fallback;
}

function buildSwiftObjectHeaders(token: string, options: SwiftMetadataHeadersOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Auth-Token': token,
    'Content-Type': options.contentType?.trim() || 'application/octet-stream',
    ...(options.contentLength !== undefined ? { 'Content-Length': String(options.contentLength) } : {}),
    ...(options.deleteAtEpochSec !== undefined ? { 'X-Delete-At': String(options.deleteAtEpochSec) } : {}),
  };
  for (const [metaKey, metaVal] of Object.entries(options.metadata ?? {})) {
    const cleanKey = metaKey.replace(/[^A-Za-z0-9-]/g, '');
    if (cleanKey && metaVal !== undefined) headers[`X-Object-Meta-${cleanKey}`] = String(metaVal).replace(/[\r\n]+/g, ' ').slice(0, 256);
  }
  return headers;
}

const readResponseEtag = (response: Response): string | undefined =>
  response.headers.get('etag')?.trim().replace(/^"|"$/g, '') || undefined;

function parseContentLengthHeader(raw: string | string[] | null | undefined): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function* iterateUploadData(data: OpenStackUploadStreamData): AsyncGenerator<Buffer> {
  if (data instanceof Uint8Array || Buffer.isBuffer(data)) { yield Buffer.from(data); return; }
  if (isReadableStream(data)) {
    const reader = data.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) yield Buffer.from(value);
      }
    } finally { reader.releaseLock(); }
    return;
  }
  for await (const chunk of data) if (chunk?.byteLength) yield Buffer.from(chunk);
}

function parseSwiftBulkDeleteResponse(rawBody: string) {
  let responseStatus = '';
  let responseBody = '';
  let numberDeleted: number | undefined;
  let numberNotFound: number | undefined;
  const errorEntries: string[] = [];

  if (rawBody.startsWith('{')) {
    try {
      const p = JSON.parse(rawBody) as Record<string, unknown>;
      if (typeof p['Response Status'] === 'string') responseStatus = p['Response Status'].trim();
      if (typeof p['Response Body'] === 'string') responseBody = p['Response Body'].trim();
      if (typeof p['Number Deleted'] === 'number') numberDeleted = p['Number Deleted'];
      if (typeof p['Number Not Found'] === 'number') numberNotFound = p['Number Not Found'];
      if (Array.isArray(p.Errors)) {
        for (const e of p.Errors) {
          if (Array.isArray(e)) errorEntries.push(e.map((i) => String(i ?? '')).join(': '));
          else if (e !== undefined && e !== null) errorEntries.push(String(e));
        }
      }
    } catch { responseBody = rawBody; }
  } else {
    responseStatus = /^Response Status:\s*(.+)$/mi.exec(rawBody)?.[1]?.trim() ?? '';
    responseBody = rawBody;
  }
  return { responseStatus, responseBody, statusCode: Number(/^(\d{3})\b/.exec(responseStatus)?.[1]), numberDeleted, numberNotFound, errorEntries };
}

/** Generates an OpenStack Swift TempURL v1 signed with HMAC-SHA256 over unencoded PATH_INFO. */
export function generateSwiftTempUrl(input: OpenStackSwiftTempUrlInput): string {
  const method = input.method ?? 'GET';
  const container = assertContainerName(input.container);
  const objectKey = assertSwiftObjectKey(input.objectKey);
  if (!input.tempUrlKey?.trim()) throw swiftError(500, 'MISSING_TEMP_URL_KEY', 'Swift Temp-URL key is required', 'generateTempUrl');
  if (!Number.isSafeInteger(input.expiresAtEpochSec) || input.expiresAtEpochSec <= 0) {
    throw swiftError(400, 'INVALID_TEMP_URL_EXPIRY', 'Swift Temp-URL expiry must be a positive Unix timestamp', 'generateTempUrl');
  }
  const endpointParsed = validateEndpointUrl(input.endpointUrl);
  if (!endpointParsed) throw swiftError(502, 'INVALID_SWIFT_ENDPOINT', 'OpenStack Swift endpoint URL is invalid', 'generateTempUrl');

  const encodedBasePath = endpointParsed.pathname.replace(/\/+$/, '');
  const signature = createHmac('sha256', input.tempUrlKey)
    .update(`${method}\n${input.expiresAtEpochSec}\n${decodeURIComponent(encodedBasePath)}/${container}/${objectKey}`, 'utf8')
    .digest('hex');

  const encodedObjectPath = `${encodedBasePath}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(objectKey)}`;
  let finalOrigin = endpointParsed.origin;
  let finalPathname = encodedObjectPath;
  if (input.publicBaseUrl?.trim()) {
    const publicBase = new URL(normalizeOpenStackAuthUrl(input.publicBaseUrl));
    const publicPrefix = publicBase.pathname.replace(/\/+$/, '');
    finalOrigin = publicBase.origin;
    finalPathname = publicPrefix && !encodedObjectPath.startsWith(`${publicPrefix}/`) && encodedObjectPath !== publicPrefix
      ? `${publicPrefix}${encodedObjectPath}` : encodedObjectPath;
  }

  const signedUrl = new URL(finalOrigin);
  signedUrl.pathname = finalPathname;
  signedUrl.searchParams.set('temp_url_sig', signature);
  signedUrl.searchParams.set('temp_url_expires', String(input.expiresAtEpochSec));
  if (input.filename?.trim()) signedUrl.searchParams.set('filename', sanitizeDownloadFilename(input.filename));
  return signedUrl.toString();
}

export class OpenStackSwiftClient {
  private readonly normalizedAuthUrl: string;
  private readonly client: OpenStackClient;
  private readonly cacheKeyPrefix: string;

  constructor(private readonly config: OpenStackClientConfig, existingClient?: OpenStackClient) {
    this.normalizedAuthUrl = normalizeOpenStackAuthUrl(config.authUrl);
    this.client = existingClient ?? new OpenStackClient(config);
    this.cacheKeyPrefix = buildSwiftCachePrefix(config);
  }

  resolveObjectStoreEndpoint(session: OpenStackAuthSession, regionId?: string): string | null {
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const allowsUrl = (rawUrl: string) => {
      const parsed = validateEndpointUrl(rawUrl);
      return Boolean(parsed && (!authIsHttps || explicitInternal || parsed.protocol === 'https:'));
    };
    const overrideUrl = this.config.endpointOverrides?.objectStore?.trim();
    if (overrideUrl) return allowsUrl(overrideUrl) ? overrideUrl.replace(/\/+$/, '') : null;

    const interfaceOrder = explicitInternal ? ['internal', 'public'] : ['public', 'internal'];
    for (const serviceType of OBJECT_STORE_SERVICE_TYPES) {
      const endpoints = session.catalog.filter((svc) => svc.type === serviceType).flatMap((svc) => svc.endpoints);
      if (!endpoints.length) continue;
      const regionMatched = targetRegion ? endpoints.filter((ep) => (ep.region_id ?? ep.region) === targetRegion) : endpoints;
      for (const iface of interfaceOrder) {
        const match = regionMatched.find((ep) => ep.interface === iface && ep.url.trim() && allowsUrl(ep.url));
        if (match) return match.url.trim().replace(/\/+$/, '');
      }
    }
    return null;
  }

  async hasObjectStorage(regionId?: string, options: { skipCache?: boolean } = {}): Promise<boolean> {
    const targetRegion = (regionId ?? this.config.regionId ?? '').trim();
    const cacheKey = `${this.cacheKeyPrefix}:${targetRegion}`;
    if (!options.skipCache) {
      const cached = objectStorageCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const available = this.resolveObjectStoreEndpoint(await this.client.authenticate(), targetRegion || undefined) !== null;
    objectStorageCache.set(cacheKey, available, Date.now() + (available ? OBJECT_STORAGE_POSITIVE_CACHE_TTL_MS : OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS));
    return available;
  }

  async getEndpointUrl(regionId?: string): Promise<string> {
    return (await this.authAndEndpoint(regionId)).baseUrl;
  }

  async ensureContainer(containerName: string, regionId?: string): Promise<void> {
    const container = assertContainerName(containerName);
    const { baseUrl, token } = await this.authAndEndpoint(regionId);
    const res = await this.dispatch({ method: 'PUT', url: `${baseUrl}/${encodeURIComponent(container)}`, headers: { 'X-Auth-Token': token }, timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS, operation: 'ensureContainer', extraSecrets: [token] });
    void res.body?.cancel();
  }

  async putObjectStream(
    containerName: string,
    objectKey: string,
    data: OpenStackUploadStreamData,
    options: OpenStackSwiftPutOptions = {},
  ): Promise<{ etag?: string; isSlo?: boolean; segmentCount?: number }> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
    const sloThreshold = readPositiveIntSetting(options.sloThresholdBytes, 'OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES', DEFAULT_SWIFT_SLO_THRESHOLD_BYTES);
    const sloSegmentSize = readPositiveIntSetting(options.sloSegmentBytes, 'OPENSTACK_SWIFT_SLO_SEGMENT_BYTES', DEFAULT_SWIFT_SLO_SEGMENT_BYTES);
    if (options.contentLength !== undefined) {
      return options.contentLength > sloThreshold
        ? this.uploadStreamWithSlo(container, key, data, sloSegmentSize, options, true, sloThreshold)
        : this.putSingleObject(container, key, data, options);
    }
    return sloSegmentSize <= sloThreshold
      ? this.uploadStreamWithSlo(container, key, data, sloSegmentSize, options, false, sloThreshold)
      : this.putSingleObject(container, key, data, options);
  }

  private async putSingleObject(container: string, key: string, data: OpenStackUploadStreamData, options: OpenStackSwiftPutOptions): Promise<{ etag?: string; isSlo?: false }> {
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const response = await this.dispatch({
      method: 'PUT', url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`,
      headers: buildSwiftObjectHeaders(token, options), body: data,
      timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS, abortSignal: options.abortSignal,
      operation: 'putObjectStream', extraSecrets: [token],
    });
    const etag = readResponseEtag(response);
    void response.body?.cancel();
    return { ...(etag ? { etag } : {}), isSlo: false };
  }

  private async uploadStreamWithSlo(
    container: string, key: string, data: OpenStackUploadStreamData, sloSegmentSize: number,
    options: OpenStackSwiftPutOptions, forceSlo: boolean, sloThreshold: number,
  ): Promise<{ etag?: string; isSlo?: boolean; segmentCount?: number }> {
    const uploadedSegmentKeys: string[] = [];
    const segments: OpenStackSwiftSloSegment[] = [];
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let totalBytes = 0;
    let switchedToSlo = forceSlo;

    const flushSegment = async (buf: Buffer) => {
      const segmentKey = `${key}.segments/${String(segments.length + 1).padStart(6, '0')}`;
      uploadedSegmentKeys.push(segmentKey);
      const res = await this.putSingleObject(container, segmentKey, buf, {
        regionId: options.regionId, contentType: 'application/octet-stream', contentLength: buf.length,
        deleteAtEpochSec: options.deleteAtEpochSec, timeoutMs: options.timeoutMs, abortSignal: options.abortSignal,
      });
      segments.push({ path: `/${container}/${segmentKey}`, etag: res.etag || createHash('md5').update(buf).digest('hex'), sizeBytes: buf.length });
    };

    try {
      for await (const chunk of iterateUploadData(data)) {
        if (options.abortSignal?.aborted) throw new Error('Swift SLO upload aborted');
        for (let offset = 0; offset < chunk.length; ) {
          const sliceEnd = Math.min(chunk.length, offset + (sloSegmentSize - pendingBytes));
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
      if (pendingBytes > 0) await flushSegment(Buffer.concat(pendingChunks, pendingBytes));
      return { ...(await this.putSloManifest(container, key, segments, options)), isSlo: true, segmentCount: segments.length };
    } catch (error) {
      for (const segKey of uploadedSegmentKeys) {
        await this.deleteObject(container, segKey, { regionId: options.regionId, ignoreNotFound: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  async putSloManifest(
    containerName: string, manifestObjectKey: string, segments: readonly OpenStackSwiftSloSegment[],
    options: { regionId?: string; contentType?: string; deleteAtEpochSec?: number; metadata?: Record<string, string>; timeoutMs?: number; abortSignal?: AbortSignal } = {},
  ): Promise<{ etag?: string }> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(manifestObjectKey);
    if (!segments.length) throw swiftError(400, 'EMPTY_SLO_MANIFEST', 'Swift SLO manifest requires at least one segment', 'putSloManifest');
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const payload = Buffer.from(
      JSON.stringify(segments.map((s) => ({ path: s.path.startsWith('/') ? s.path : `/${s.path}`, etag: s.etag.replace(/^"|"$/g, ''), size_bytes: s.sizeBytes }))),
      'utf8',
    );
    const response = await this.dispatch({
      method: 'PUT', url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}?multipart-manifest=put`,
      headers: buildSwiftObjectHeaders(token, { ...options, contentLength: payload.length }), body: payload,
      timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TIMEOUT_MS, abortSignal: options.abortSignal,
      operation: 'putSloManifest', extraSecrets: [token],
    });
    const etag = readResponseEtag(response);
    void response.body?.cancel();
    return etag ? { etag } : {};
  }

  async deleteSloObject(containerName: string, manifestObjectKey: string, options: { regionId?: string; ignoreNotFound?: boolean } = {}): Promise<void> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(manifestObjectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    try {
      const response = await this.dispatch({
        method: 'DELETE', url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}?multipart-manifest=delete`,
        headers: { 'X-Auth-Token': token, Accept: 'application/json' }, timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS,
        operation: 'deleteSloObject', extraSecrets: [token],
      });
      const trimmed = (await response.text().catch(() => '')).trim();
      if (!trimmed) return;

      const parsed = parseSwiftBulkDeleteResponse(trimmed);
      const combined = [parsed.responseStatus, parsed.responseBody, ...parsed.errorEntries].filter(Boolean).join(' | ');
      if (parsed.statusCode === 400 || /not an slo manifest/i.test(combined)) {
        await this.deleteObject(container, key, options);
        return;
      }

      const non404Errors = parsed.errorEntries.filter((e) => !/\b404\b|not found/i.test(e));
      const isPureNotFound = parsed.statusCode === 404 ||
        (parsed.numberNotFound !== undefined && parsed.numberNotFound > 0 && (parsed.numberDeleted ?? 0) === 0 && non404Errors.length === 0);
      if (isPureNotFound) {
        if (options.ignoreNotFound) return;
        throw swiftError(404, 'SWIFT_OBJECT_NOT_FOUND', `Swift object ${container}/${key} not found`, 'deleteSloObject');
      }

      const hasFailureStatus = Number.isFinite(parsed.statusCode) && parsed.statusCode >= 400;
      const relevantErrors = options.ignoreNotFound ? non404Errors : parsed.errorEntries;
      if (hasFailureStatus || relevantErrors.length > 0) {
        const resolvedStatus = hasFailureStatus ? parsed.statusCode : 502;
        throw swiftError(
          resolvedStatus, 'SWIFT_SLO_DELETE_FAILED',
          `Swift SLO bulk delete failed (${parsed.responseStatus || resolvedStatus}): ${relevantErrors.join('; ') || parsed.responseBody || 'unknown error'}`.slice(0, 512),
          'deleteSloObject', resolvedStatus >= 500 || resolvedStatus === 429,
        );
      }
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 400) { await this.deleteObject(container, key, options); return; }
      if (options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) return;
      throw error;
    }
  }

  async openObjectDownloadStream(containerName: string, objectKey: string, options: { regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {}): Promise<GlanceDownloadStream> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    return openStreamingDownload(this.config, {
      url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`, token,
      timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS, abortSignal: options.abortSignal,
      service: 'object-store', operation: 'openObjectDownloadStream',
    });
  }

  async deleteObject(containerName: string, objectKey: string, options: { regionId?: string; ignoreNotFound?: boolean } = {}): Promise<void> {
    const container = assertContainerName(containerName);
    const key = assertSwiftObjectKey(objectKey);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    try {
      const res = await this.dispatch({
        method: 'DELETE', url: `${baseUrl}/${encodeURIComponent(container)}/${encodeSwiftObjectKey(key)}`,
        headers: { 'X-Auth-Token': token }, timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS, operation: 'deleteObject', extraSecrets: [token],
      });
      void res.body?.cancel();
    } catch (error) {
      if (options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) return;
      throw error;
    }
  }

  async listObjects(containerName: string, options: { prefix?: string; limit?: number; regionId?: string } = {}): Promise<OpenStackSwiftObject[]> {
    const container = assertContainerName(containerName);
    const { baseUrl, token } = await this.authAndEndpoint(options.regionId);
    const requestedLimit = options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : undefined;
    const results: OpenStackSwiftObject[] = [];
    const seen = new Set<string>();
    let marker = '';

    for (let page = 0; page < 100; page += 1) {
      const url = new URL(`${baseUrl}/${encodeURIComponent(container)}`);
      url.searchParams.set('format', 'json');
      if (options.prefix) url.searchParams.set('prefix', options.prefix);
      if (requestedLimit !== undefined) url.searchParams.set('limit', String(requestedLimit));
      if (marker) url.searchParams.set('marker', marker);

      let parsed: unknown;
      try {
        const res = await this.dispatch({ method: 'GET', url: url.toString(), headers: { 'X-Auth-Token': token, Accept: 'application/json' }, timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS, operation: 'listObjects', extraSecrets: [token] });
        const text = await res.text();
        if (!text.trim()) break;
        parsed = JSON.parse(text);
      } catch (error) {
        if (error instanceof OpenStackRequestError && error.status === 404) return results;
        throw error;
      }
      if (!Array.isArray(parsed) || !parsed.length) break;

      let added = 0;
      let lastName = '';
      let validCount = 0;
      for (const raw of parsed) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        if (typeof item.name !== 'string' || !item.name) continue;
        validCount += 1;
        lastName = item.name;
        if (seen.has(item.name)) continue;
        seen.add(item.name);
        results.push({
          name: item.name,
          bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? item.bytes : 0,
          ...(typeof item.hash === 'string' ? { hash: item.hash } : {}),
          ...(typeof item.content_type === 'string' ? { contentType: item.content_type } : {}),
          ...(typeof item.last_modified === 'string' ? { lastModified: item.last_modified } : {}),
        });
        added += 1;
      }
      if (added === 0 || !lastName || lastName === marker || (requestedLimit !== undefined && validCount < requestedLimit)) break;
      marker = lastName;
    }
    return results;
  }

  async ensureAccountTempUrlKey(regionId?: string): Promise<string> {
    const cacheKey = `${this.cacheKeyPrefix}:${(regionId ?? this.config.regionId ?? '').trim()}`;
    const cached = tempUrlKeyCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const pending = inFlightTempUrlKey.get(cacheKey);
    if (pending) return pending;

    const work = (async (): Promise<string> => {
      const { baseUrl, token } = await this.authAndEndpoint(regionId);
      const headRes = await this.dispatch({ method: 'HEAD', url: baseUrl, headers: { 'X-Auth-Token': token }, timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS, operation: 'headAccountTempUrlKey', extraSecrets: [token] });
      void headRes.body?.cancel();
      const existing = headRes.headers.get('x-account-meta-temp-url-key')?.trim() || headRes.headers.get('x-account-meta-temp-url-key-2')?.trim();
      if (existing) { tempUrlKeyCache.set(cacheKey, existing, Date.now() + TEMP_URL_KEY_CACHE_TTL_MS); return existing; }

      const generatedKey = process.env.OPENSTACK_SWIFT_TEMP_URL_KEY?.trim() || randomBytes(32).toString('hex');
      const postRes = await this.dispatch({
        method: 'POST', url: baseUrl, headers: { 'X-Auth-Token': token, 'X-Account-Meta-Temp-Url-Key': generatedKey },
        timeoutMs: DEFAULT_SWIFT_TIMEOUT_MS, operation: 'setAccountTempUrlKey', extraSecrets: [token, generatedKey],
      });
      void postRes.body?.cancel();
      tempUrlKeyCache.set(cacheKey, generatedKey, Date.now() + TEMP_URL_KEY_CACHE_TTL_MS);
      return generatedKey;
    })().finally(() => { if (inFlightTempUrlKey.get(cacheKey) === work) inFlightTempUrlKey.delete(cacheKey); });

    inFlightTempUrlKey.set(cacheKey, work);
    return work;
  }

  generateTempUrl(input: OpenStackSwiftTempUrlInput): string { return generateSwiftTempUrl(input); }

  private async authAndEndpoint(regionId?: string): Promise<{ baseUrl: string; token: string }> {
    const session = await this.client.authenticate();
    const baseUrl = this.resolveObjectStoreEndpoint(session, regionId);
    if (!baseUrl) throw swiftError(404, 'OBJECT_STORE_ENDPOINT_NOT_FOUND', 'OpenStack Keystone catalog does not advertise an object-store (Swift) endpoint', 'resolveEndpoint');
    return { baseUrl, token: session.token };
  }

  private async dispatch(input: {
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE'; url: string; headers: Record<string, string>;
    body?: OpenStackUploadStreamData; timeoutMs: number; abortSignal?: AbortSignal; operation: string; extraSecrets: readonly string[];
  }): Promise<Response> {
    const secrets = [this.config.accessKeyId, this.config.accessKeySecret, ...input.extraSecrets];
    let response: Response;
    try {
      response = await dispatchOpenStackHttp({ ...input, fetchImpl: this.config.fetchImpl, insecure: this.config.insecure, caCert: this.config.caCert });
    } catch (error) {
      const aborted = Boolean(input.abortSignal?.aborted);
      throw swiftError(
        0, aborted ? 'SWIFT_REQUEST_ABORTED' : 'SWIFT_NETWORK_OR_TIMEOUT',
        `OpenStack object-store:${input.operation} failed: ${sanitizeOpenStackErrorSnippet(error instanceof Error ? error.message : String(error), secrets, 240)}`,
        input.operation, !aborted,
      );
    }
    if (!response.ok) {
      const snippet = sanitizeOpenStackErrorSnippet(await response.text().catch(() => ''), secrets, 240);
      throw swiftError(
        response.status, `HTTP_${response.status}`,
        `OpenStack object-store:${input.operation} failed (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`,
        input.operation, response.status >= 500 || response.status === 429,
      );
    }
    return response;
  }
}

export async function openGlanceImageDownloadStream(
  client: OpenStackClient, config: OpenStackClientConfig, imageId: string,
  options: { regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
): Promise<GlanceDownloadStream> {
  if (!imageId?.trim() || /[/\\?#\s]/.test(imageId)) {
    throw swiftError(400, 'INVALID_IDENTIFIER', 'Invalid OpenStack imageId', 'downloadImageDataStream', false, 'image');
  }
  const session = await client.authenticate();
  const base = ensureVersionedBaseUrl(client.resolveEndpoint(session, 'image', options.regionId), 'v2');
  return openStreamingDownload(config, {
    url: `${base}/images/${encodeURIComponent(imageId)}/file`, token: session.token,
    timeoutMs: options.timeoutMs ?? DEFAULT_SWIFT_TRANSFER_TIMEOUT_MS, abortSignal: options.abortSignal,
    service: 'image', operation: 'downloadImageDataStream',
  });
}

function openStreamingDownload(
  config: OpenStackClientConfig,
  input: { url: string; token: string; timeoutMs: number; abortSignal?: AbortSignal; service: string; operation: string },
): Promise<GlanceDownloadStream> {
  if (input.abortSignal?.aborted) {
    return Promise.reject(swiftError(0, 'DOWNLOAD_ABORTED', `OpenStack ${input.service}:${input.operation} aborted`, input.operation, false, input.service));
  }
  const secrets = [config.accessKeyId, config.accessKeySecret, input.token];
  const headers = { 'X-Auth-Token': input.token };
  const useCustomTls = !config.fetchImpl && input.url.startsWith('https://') && (config.insecure === true || Boolean(config.caCert));
  return useCustomTls
    ? openNodeStreamingGet({ ...input, headers, insecure: config.insecure === true, caCert: config.caCert, secrets })
    : openFetchStreamingGet({ ...input, fetchFn: config.fetchImpl ?? globalThis.fetch, headers, secrets });
}

async function openFetchStreamingGet(input: {
  fetchFn: typeof fetch; url: string; headers: Record<string, string>; timeoutMs: number;
  abortSignal?: AbortSignal; secrets: readonly string[]; service: string; operation: string;
}): Promise<GlanceDownloadStream> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  input.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  timer.unref?.();
  const cleanup = () => { clearTimeout(timer); input.abortSignal?.removeEventListener('abort', onExternalAbort); };

  let response: Response;
  try {
    response = await input.fetchFn(input.url, { method: 'GET', headers: input.headers, redirect: 'error', signal: controller.signal });
  } catch (error) {
    cleanup();
    throw swiftError(
      0, input.abortSignal?.aborted ? 'DOWNLOAD_ABORTED' : 'GLANCE_DOWNLOAD_NETWORK_ERROR',
      `OpenStack ${input.service}:${input.operation} failed: ${sanitizeOpenStackErrorSnippet(error instanceof Error ? error.message : String(error), input.secrets, 240)}`,
      input.operation, !input.abortSignal?.aborted, input.service,
    );
  }
  if (!response.ok) {
    cleanup();
    const snippet = sanitizeOpenStackErrorSnippet(await response.text().catch(() => ''), input.secrets, 240);
    throw swiftError(
      response.status, `HTTP_${response.status}`,
      `OpenStack ${input.service}:${input.operation} failed (HTTP ${response.status}): ${snippet}`,
      input.operation, response.status >= 500 || response.status === 429, input.service,
    );
  }

  const contentLength = parseContentLengthHeader(response.headers.get('content-length'));
  const contentType = response.headers.get('content-type')?.trim() || 'application/octet-stream';
  const nodeStream = response.body ? Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream) : Readable.from([]);
  nodeStream.once('end', cleanup);
  nodeStream.once('close', cleanup);
  nodeStream.once('error', cleanup);
  return {
    stream: nodeStream, ...(contentLength !== undefined ? { contentLength } : {}), contentType,
    abort: () => { cleanup(); controller.abort(); if (!nodeStream.destroyed) nodeStream.destroy(); },
  };
}

function openNodeStreamingGet(input: {
  url: string; headers: Record<string, string>; timeoutMs: number; insecure: boolean; caCert?: string;
  abortSignal?: AbortSignal; secrets: readonly string[]; service: string; operation: string;
}): Promise<GlanceDownloadStream> {
  const parsed = new URL(input.url);
  const isHttps = parsed.protocol === 'https:';
  const agent = isHttps ? new https.Agent({ rejectUnauthorized: !input.insecure, ...(input.caCert ? { ca: input.caCert } : {}), keepAlive: false }) : undefined;

  return new Promise<GlanceDownloadStream>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let req: http.ClientRequest | null = null;
    const teardown = () => { input.abortSignal?.removeEventListener('abort', onAbort); agent?.destroy(); };
    const failOnce = (err: unknown) => { if (settled) return; settled = true; teardown(); reject(err); };
    const onAbort = () => {
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      if (req && !req.destroyed) req.destroy();
      failOnce(swiftError(0, 'DOWNLOAD_ABORTED', `OpenStack ${input.service}:${input.operation} aborted`, input.operation, false, input.service));
    };

    input.abortSignal?.addEventListener('abort', onAbort, { once: true });
    req = (isHttps ? https : http).request(parsed, { method: 'GET', headers: input.headers, agent, timeout: input.timeoutMs }, (res) => {
      activeRes = res;
      const status = res.statusCode ?? 500;
      if (status < 200 || status >= 300) {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const snippet = sanitizeOpenStackErrorSnippet(Buffer.concat(chunks).toString('utf8'), input.secrets, 240);
          failOnce(swiftError(status, `HTTP_${status}`, `OpenStack ${input.service}:${input.operation} failed (HTTP ${status})${snippet ? `: ${snippet}` : ''}`, input.operation, status >= 500 || status === 429, input.service));
        });
        res.on('error', failOnce);
        return;
      }
      settled = true;
      const contentLength = parseContentLengthHeader(res.headers['content-length']);
      const ct = res.headers['content-type'];
      const contentType = (Array.isArray(ct) ? ct[0] : ct)?.trim() || 'application/octet-stream';
      res.once('end', teardown);
      res.once('close', teardown);
      res.once('error', teardown);
      resolve({ stream: res, ...(contentLength !== undefined ? { contentLength } : {}), contentType, abort: onAbort });
    });

    req.on('timeout', () => { req?.destroy(); failOnce(swiftError(0, 'GLANCE_DOWNLOAD_TIMEOUT', `OpenStack ${input.service}:${input.operation} timed out`, input.operation, true, input.service)); });
    req.on('error', (err) => failOnce(swiftError(0, 'GLANCE_DOWNLOAD_NETWORK_ERROR', `OpenStack ${input.service}:${input.operation} failed: ${sanitizeOpenStackErrorSnippet(err.message, input.secrets, 240)}`, input.operation, true, input.service)));
    req.end();
  });
}

export async function probeOpenStackObjectStorage(config: OpenStackClientConfig, regionId?: string): Promise<boolean> {
  const targetRegion = (regionId ?? config.regionId ?? '').trim();
  let cacheKey: string;
  try { cacheKey = `${buildSwiftCachePrefix(config)}:${targetRegion}`; } catch { return false; }
  const cached = objectStorageCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    return await new OpenStackSwiftClient({ ...config, timeoutMs: Math.min(config.timeoutMs ?? OBJECT_STORAGE_PROBE_TIMEOUT_MS, OBJECT_STORAGE_PROBE_TIMEOUT_MS), maxRetries: 0 }).hasObjectStorage(targetRegion || undefined);
  } catch {
    objectStorageCache.set(cacheKey, false, Date.now() + OBJECT_STORAGE_NEGATIVE_CACHE_TTL_MS);
    return false;
  }
}
