import { createHash } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';

import { retryReadOnlyCloudRequest } from '../provisioning/provision-perf.utils';
import {
  buildOpenStackAccountUid,
  isBlockedMetadataHost,
  isOpenStackIdentifier,
  normalizeOpenStackAuthUrl,
  normalizeOpenStackKeystoneV3Url,
  rewriteNoVncConsoleUrl,
  sortOpenStackFlavors,
  type OpenStackAuthSession,
  type OpenStackAvailabilityZone,
  type OpenStackCatalogEndpoint,
  type OpenStackCatalogService,
  type OpenStackClientConfig,
  type OpenStackComputeLimits,
  type OpenStackCreateImageInput,
  type OpenStackCreateImageResult,
  type OpenStackCredentialValidationResult,
  type OpenStackDeleteOptions,
  type OpenStackFlavor,
  type OpenStackFloatingIp,
  type OpenStackImage,
  type OpenStackNetwork,
  type OpenStackNetworkQuotaDetails,
  type OpenStackNoVncConsole,
  type OpenStackPort,
  type OpenStackPortForwarding,
  type OpenStackQuotaUsage,
  type OpenStackRegion,
  type OpenStackRouter,
  type OpenStackSecurityGroup,
  type OpenStackServer,
  type OpenStackServerAction,
  type OpenStackServerActionOptions,
  type OpenStackServerAddress,
  type OpenStackServiceType,
  type OpenStackSnapshot,
  type OpenStackSubnet,
  type OpenStackUploadStreamData,
  type OpenStackVolume,
  type OpenStackVolumeAttachment,
  type OpenStackVolumeLimits,
} from './openstack-types';

export * from './openstack-types';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;
const TOKEN_REFRESH_LEAD_MS = 60_000;
const MAX_PAGINATION_PAGES = 100;
const MAX_TOKEN_CACHE_ENTRIES = 128;
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const SERVICE_TYPE_ALIASES: Record<OpenStackServiceType, readonly string[]> = {
  identity: ['identity'],
  compute: ['compute'],
  network: ['network'],
  image: ['image'],
  volumev3: ['volumev3', 'block-storage', 'volumev2', 'volume'],
};

type CachedTokenEntry = {
  session: OpenStackAuthSession;
};

const tokenCache = new Map<string, CachedTokenEntry>();
const inFlightAuth = new Map<string, Promise<OpenStackAuthSession>>();

export function clearOpenStackTokenCache(): void {
  tokenCache.clear();
  inFlightAuth.clear();
}

function storeCachedToken(cacheKey: string, session: OpenStackAuthSession): void {
  const now = Date.now();
  for (const [key, entry] of tokenCache.entries()) {
    if (entry.session.expiresAt.getTime() - now <= TOKEN_REFRESH_LEAD_MS) {
      tokenCache.delete(key);
    }
  }
  tokenCache.delete(cacheKey);
  while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    tokenCache.delete(oldestKey);
  }
  tokenCache.set(cacheKey, { session });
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
    const scope = input.service && input.operation ? ` (${input.service}:${input.operation})` : input.service ? ` (${input.service})` : '';
    const requestPart = input.requestId ? ` [requestId=${input.requestId}]` : '';
    super(input.message || `OpenStack request failed${scope}: HTTP ${input.status} ${input.code}${requestPart}`);
    this.name = 'OpenStackRequestError';
    this.status = input.status;
    this.code = input.code;
    this.service = input.service;
    this.operation = input.operation;
    this.requestId = input.requestId;
    this.retryable = input.retryable ?? (input.status === 0 || RETRYABLE_HTTP_STATUSES.has(input.status));
  }
}

type LowLevelRequestOptions = {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: string | OpenStackUploadStreamData;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  retryable?: boolean;
  service: string;
  operation: string;
  extraSecrets?: readonly string[];
};

function hashShort(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sanitizeErrorSnippet(raw: string, secrets: readonly string[]): string {
  let clean = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && clean.includes(secret)) {
      clean = clean.split(secret).join('***');
    }
  }
  return clean;
}

function readSafeRequestId(headers: Headers, secrets: readonly string[]): string | undefined {
  const raw = headers.get('x-openstack-request-id') ?? headers.get('x-compute-request-id');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(trimmed)) return undefined;
  if (secrets.some((secret) => secret && trimmed.includes(secret))) return undefined;
  return trimmed;
}

function ensureVersionedBaseUrl(endpointUrl: string, versionPath: string): string {
  const trimmed = endpointUrl.replace(/\/+$/, '');
  const versionRegex = new RegExp(`/${versionPath.replace('.', '\\.')}(?:/.*)?$`);
  if (versionRegex.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/${versionPath}`;
}

function appendQuery(baseUrl: string, path: string, query?: Record<string, string | number | boolean | undefined>): string {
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

function toNodeReadable(data: OpenStackUploadStreamData): Readable {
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
    if (typeof input.body === 'string' || input.body instanceof Uint8Array || Buffer.isBuffer(input.body)) {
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStringMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  if (!rec) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string') result[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') result[k] = String(v);
  }
  return result;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function parseServer(raw: Record<string, unknown>): OpenStackServer {
  const addressesRaw = asRecord(raw.addresses) ?? {};
  const addresses: Record<string, OpenStackServerAddress[]> = {};
  for (const [netName, entries] of Object.entries(addressesRaw)) {
    if (!Array.isArray(entries)) continue;
    addresses[netName] = entries
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry.addr === 'string'))
      .map((entry) => ({
        addr: String(entry.addr),
        version: typeof entry.version === 'number' ? entry.version : 4,
        ...(typeof entry['OS-EXT-IPS:type'] === 'string' ? { type: entry['OS-EXT-IPS:type'] } : {}),
        ...(typeof entry['OS-EXT-IPS-MAC:mac_addr'] === 'string'
          ? { macAddr: entry['OS-EXT-IPS-MAC:mac_addr'] }
          : {}),
      }));
  }
  const flavorRaw = asRecord(raw.flavor);
  const imageRaw = asRecord(raw.image);
  const faultRaw = asRecord(raw.fault);

  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    status: String(raw.status ?? ''),
    vmState: typeof raw['OS-EXT-STS:vm_state'] === 'string' ? raw['OS-EXT-STS:vm_state'] : null,
    taskState: typeof raw['OS-EXT-STS:task_state'] === 'string' ? raw['OS-EXT-STS:task_state'] : null,
    powerState: readNumber(raw['OS-EXT-STS:power_state']),
    availabilityZone:
      typeof raw['OS-EXT-AZ:availability_zone'] === 'string'
        ? raw['OS-EXT-AZ:availability_zone']
        : null,
    hostId: readString(raw.hostId) ?? null,
    ...(flavorRaw
      ? {
          flavor: {
            id: readString(flavorRaw.id),
            originalName: readString(flavorRaw.original_name),
            vcpus: readNumber(flavorRaw.vcpus),
            ram: readNumber(flavorRaw.ram),
            disk: readNumber(flavorRaw.disk),
          },
        }
      : {}),
    imageId: imageRaw ? readString(imageRaw.id) ?? null : readString(raw.image) ?? null,
    addresses,
    metadata: readStringMap(raw.metadata),
    created: readString(raw.created),
    updated: readString(raw.updated),
    ...(faultRaw
      ? {
          fault: {
            code: readNumber(faultRaw.code),
            message: readString(faultRaw.message),
            details: readString(faultRaw.details),
          },
        }
      : {}),
  };
}

function parseNetwork(raw: Record<string, unknown>): OpenStackNetwork {
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    description: readString(raw.description),
    status: readString(raw.status),
    adminStateUp: typeof raw.admin_state_up === 'boolean' ? raw.admin_state_up : undefined,
    shared: typeof raw.shared === 'boolean' ? raw.shared : undefined,
    external: typeof raw['router:external'] === 'boolean' ? raw['router:external'] : undefined,
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    subnets: readStringArray(raw.subnets),
    tags: readStringArray(raw.tags),
    availabilityZones: Array.isArray(raw.availability_zones)
      ? readStringArray(raw.availability_zones)
      : undefined,
  };
}

function parseSubnet(raw: Record<string, unknown>): OpenStackSubnet {
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    description: readString(raw.description),
    networkId: String(raw.network_id ?? ''),
    cidr: String(raw.cidr ?? ''),
    ipVersion: readNumber(raw.ip_version) ?? 4,
    gatewayIp: typeof raw.gateway_ip === 'string' ? raw.gateway_ip : null,
    enableDhcp: typeof raw.enable_dhcp === 'boolean' ? raw.enable_dhcp : undefined,
    dnsNameservers: readStringArray(raw.dns_nameservers),
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    tags: readStringArray(raw.tags),
  };
}

function parsePort(raw: Record<string, unknown>): OpenStackPort {
  const fixedIpsRaw = Array.isArray(raw.fixed_ips) ? raw.fixed_ips : [];
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    description: readString(raw.description),
    networkId: String(raw.network_id ?? ''),
    status: readString(raw.status),
    deviceId: readString(raw.device_id),
    deviceOwner: readString(raw.device_owner),
    macAddress: readString(raw.mac_address),
    fixedIps: fixedIpsRaw
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .map((entry) => ({
        subnetId: String(entry.subnet_id ?? ''),
        ipAddress: String(entry.ip_address ?? ''),
      })),
    securityGroups: readStringArray(raw.security_groups),
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    tags: readStringArray(raw.tags),
  };
}

function parseRouter(raw: Record<string, unknown>): OpenStackRouter {
  const extRaw = asRecord(raw.external_gateway_info);
  const extFixedRaw = extRaw && Array.isArray(extRaw.external_fixed_ips) ? extRaw.external_fixed_ips : undefined;
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    description: readString(raw.description),
    status: readString(raw.status),
    adminStateUp: typeof raw.admin_state_up === 'boolean' ? raw.admin_state_up : undefined,
    externalGatewayInfo: extRaw
      ? {
          networkId: String(extRaw.network_id ?? ''),
          enableSnat: typeof extRaw.enable_snat === 'boolean' ? extRaw.enable_snat : undefined,
          externalFixedIps: extFixedRaw
            ?.map((item) => asRecord(item))
            .filter((item): item is Record<string, unknown> => Boolean(item))
            .map((item) => ({
              subnetId: readString(item.subnet_id),
              ipAddress: readString(item.ip_address),
            })),
        }
      : null,
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    tags: readStringArray(raw.tags),
  };
}

function parseFloatingIp(raw: Record<string, unknown>): OpenStackFloatingIp {
  return {
    id: String(raw.id ?? ''),
    floatingIpAddress: String(raw.floating_ip_address ?? ''),
    fixedIpAddress: typeof raw.fixed_ip_address === 'string' ? raw.fixed_ip_address : null,
    floatingNetworkId: String(raw.floating_network_id ?? ''),
    routerId: typeof raw.router_id === 'string' ? raw.router_id : null,
    portId: typeof raw.port_id === 'string' ? raw.port_id : null,
    status: readString(raw.status),
    description: readString(raw.description),
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    tags: readStringArray(raw.tags),
  };
}

function parsePortForwarding(raw: Record<string, unknown>): OpenStackPortForwarding {
  return {
    id: String(raw.id ?? ''),
    protocol: String(raw.protocol ?? ''),
    internalIpAddress: String(raw.internal_ip_address ?? ''),
    internalPort: Number(raw.internal_port ?? 0),
    internalPortId: String(raw.internal_port_id ?? ''),
    externalPort: Number(raw.external_port ?? 0),
    description: readString(raw.description),
  };
}

function parseSecurityGroup(raw: Record<string, unknown>): OpenStackSecurityGroup {
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    description: readString(raw.description),
    projectId: readString(raw.project_id) ?? readString(raw.tenant_id),
    securityGroupRules: Array.isArray(raw.security_group_rules)
      ? raw.security_group_rules
          .map((rule) => asRecord(rule))
          .filter((rule): rule is Record<string, unknown> => Boolean(rule))
      : [],
    tags: readStringArray(raw.tags),
  };
}

const KNOWN_IMAGE_KEYS = new Set([
  'id',
  'name',
  'status',
  'visibility',
  'disk_format',
  'container_format',
  'min_disk',
  'min_ram',
  'size',
  'virtual_size',
  'checksum',
  'os_type',
  'os_distro',
  'architecture',
  'hw_firmware_type',
  'owner',
  'protected',
  'tags',
  'created_at',
  'updated_at',
  'self',
  'file',
  'schema',
]);

function parseImage(raw: Record<string, unknown>): OpenStackImage {
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_IMAGE_KEYS.has(key)) {
      properties[key] = value;
    }
  }
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    status: String(raw.status ?? ''),
    visibility: readString(raw.visibility),
    diskFormat: typeof raw.disk_format === 'string' ? raw.disk_format : null,
    containerFormat: typeof raw.container_format === 'string' ? raw.container_format : null,
    minDisk: readNumber(raw.min_disk),
    minRam: readNumber(raw.min_ram),
    size: typeof raw.size === 'number' ? raw.size : null,
    virtualSize: typeof raw.virtual_size === 'number' ? raw.virtual_size : null,
    checksum: typeof raw.checksum === 'string' ? raw.checksum : null,
    osType: typeof raw.os_type === 'string' ? raw.os_type : null,
    osDistro: typeof raw.os_distro === 'string' ? raw.os_distro : null,
    architecture: typeof raw.architecture === 'string' ? raw.architecture : null,
    hwFirmwareType: typeof raw.hw_firmware_type === 'string' ? raw.hw_firmware_type : null,
    owner: typeof raw.owner === 'string' ? raw.owner : null,
    protected: typeof raw.protected === 'boolean' ? raw.protected : undefined,
    tags: readStringArray(raw.tags),
    createdAt: readString(raw.created_at),
    updatedAt: readString(raw.updated_at),
    properties,
  };
}

function parseVolume(raw: Record<string, unknown>): OpenStackVolume {
  const attachmentsRaw = Array.isArray(raw.attachments) ? raw.attachments : [];
  const bootableRaw = raw.bootable;
  const bootable =
    typeof bootableRaw === 'boolean'
      ? bootableRaw
      : typeof bootableRaw === 'string'
        ? bootableRaw.toLowerCase() === 'true'
        : undefined;
  return {
    id: String(raw.id ?? ''),
    name: typeof raw.name === 'string' ? raw.name : null,
    status: String(raw.status ?? ''),
    size: readNumber(raw.size) ?? 0,
    volumeType: typeof raw.volume_type === 'string' ? raw.volume_type : null,
    availabilityZone: typeof raw.availability_zone === 'string' ? raw.availability_zone : null,
    bootable,
    encrypted: typeof raw.encrypted === 'boolean' ? raw.encrypted : undefined,
    snapshotId: typeof raw.snapshot_id === 'string' ? raw.snapshot_id : null,
    attachments: attachmentsRaw
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => ({
        id: readString(item.attachment_id) ?? readString(item.id),
        serverId: readString(item.server_id),
        device: readString(item.device),
        volumeId: readString(item.volume_id),
      })),
    metadata: readStringMap(raw.metadata),
    createdAt: readString(raw.created_at),
    updatedAt: readString(raw.updated_at),
  };
}

function parseSnapshot(raw: Record<string, unknown>): OpenStackSnapshot {
  return {
    id: String(raw.id ?? ''),
    name: typeof raw.name === 'string' ? raw.name : null,
    status: String(raw.status ?? ''),
    volumeId: String(raw.volume_id ?? ''),
    size: readNumber(raw.size) ?? 0,
    description: typeof raw.description === 'string' ? raw.description : null,
    metadata: readStringMap(raw.metadata),
    createdAt: readString(raw.created_at),
    updatedAt: readString(raw.updated_at),
  };
}

export class OpenStackClient {
  private readonly normalizedAuthUrl: string;
  private readonly keystoneBaseUrl: string;
  private readonly cacheKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly secrets: readonly string[];

  constructor(private readonly config: OpenStackClientConfig) {
    this.normalizedAuthUrl = normalizeOpenStackAuthUrl(config.authUrl);
    this.keystoneBaseUrl = normalizeOpenStackKeystoneV3Url(this.normalizedAuthUrl);
    if (config.authType !== 'application_credential' && config.authType !== 'password') {
      throw new OpenStackRequestError({
        status: 400,
        code: 'INVALID_AUTH_TYPE',
        message: 'OpenStack authType must be application_credential or password',
        service: 'identity',
        operation: 'init',
        retryable: false,
      });
    }
    if (!config.accessKeyId?.trim() || !config.accessKeySecret) {
      throw new OpenStackRequestError({
        status: 400,
        code: 'MISSING_CREDENTIALS',
        message: 'OpenStack accessKeyId and accessKeySecret are required',
        service: 'identity',
        operation: 'init',
        retryable: false,
      });
    }
    if (config.authType === 'password' && !config.projectId?.trim() && !config.projectName?.trim()) {
      throw new OpenStackRequestError({
        status: 400,
        code: 'MISSING_PROJECT_SCOPE',
        message: 'OpenStack password authentication requires projectId or projectName',
        service: 'identity',
        operation: 'init',
        retryable: false,
      });
    }
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? 2;
    this.secrets = [config.accessKeyId, config.accessKeySecret];
    this.cacheKey = hashShort(
      JSON.stringify([
        this.normalizedAuthUrl,
        config.authType,
        config.accessKeyId,
        hashShort(config.accessKeySecret),
        config.projectId ?? '',
        config.projectName ?? '',
        config.userDomainName ?? '',
        config.projectDomainName ?? '',
        config.regionId ?? '',
        config.insecure === true,
        config.caCert ? hashShort(config.caCert) : '',
        config.endpointInterface ?? '',
        config.endpointOverrides ? JSON.stringify(config.endpointOverrides) : '',
      ]),
    );
  }

  // ==================== Identity (Keystone v3) ====================

  async authenticate(options: { forceRefresh?: boolean } = {}): Promise<OpenStackAuthSession> {
    if (!options.forceRefresh) {
      const cached = tokenCache.get(this.cacheKey);
      if (cached && cached.session.expiresAt.getTime() - Date.now() > TOKEN_REFRESH_LEAD_MS) {
        return cached.session;
      }
    } else {
      tokenCache.delete(this.cacheKey);
    }

    const pending = inFlightAuth.get(this.cacheKey);
    if (pending && !options.forceRefresh) {
      return pending;
    }

    const authPromise = this.performKeystoneAuth().finally(() => {
      if (inFlightAuth.get(this.cacheKey) === authPromise) {
        inFlightAuth.delete(this.cacheKey);
      }
    });
    inFlightAuth.set(this.cacheKey, authPromise);
    return authPromise;
  }

  async validateCredentials(): Promise<OpenStackCredentialValidationResult> {
    const session = await this.authenticate({ forceRefresh: true });
    const regions = await this.listRegions();
    const regionIds = regions.map((region) => region.id);
    const services = [...new Set(session.catalog.map((svc) => svc.type).filter(Boolean))];
    return {
      valid: true,
      projectId: session.projectId,
      ...(session.projectName ? { projectName: session.projectName } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.userName ? { userName: session.userName } : {}),
      accountUid: buildOpenStackAccountUid(this.normalizedAuthUrl, session.projectId),
      regions: regionIds,
      services,
      expiresAt: session.expiresAt.toISOString(),
      ...(session.clockSkewSeconds !== undefined ? { clockSkewSeconds: session.clockSkewSeconds } : {}),
      ...(session.clockSkewWarning ? { clockSkewWarning: session.clockSkewWarning } : {}),
    };
  }

  async listRegions(): Promise<OpenStackRegion[]> {
    const session = await this.authenticate();
    const catalogRegions = this.extractCatalogRegions(session.catalog);
    const identityBase = ensureVersionedBaseUrl(
      this.tryResolveEndpoint(session, 'identity') ?? this.keystoneBaseUrl,
      'v3',
    );
    try {
      const data = await this.authedJsonRequest<{ regions?: unknown }>({
        method: 'GET',
        url: appendQuery(identityBase, '/regions'),
        service: 'identity',
        operation: 'listRegions',
      });
      if (Array.isArray(data?.regions) && data.regions.length > 0) {
        const parsed = data.regions
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item.id === 'string' && item.id.trim()))
          .map((item) => ({
            id: String(item.id).trim(),
            ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
            parentRegionId: typeof item.parent_region_id === 'string' ? item.parent_region_id : null,
          }));
        if (parsed.length > 0) {
          return parsed;
        }
      }
    } catch (error) {
      // Project-scoped non-admin users or restricted Application Credentials without an identity
      // access_rule receive 401/403 on GET /v3/regions; fall back to verified catalog regions.
      if (!(error instanceof OpenStackRequestError && (error.status === 401 || error.status === 403 || error.status === 404))) {
        throw error;
      }
    }
    return catalogRegions.map((id) => ({ id }));
  }

  resolveEndpoint(session: OpenStackAuthSession, serviceType: OpenStackServiceType, regionId?: string): string {
    const resolved = this.tryResolveEndpoint(session, serviceType, regionId);
    if (!resolved) {
      const targetRegion = regionId ?? this.config.regionId;
      throw new OpenStackRequestError({
        status: 404,
        code: 'ENDPOINT_NOT_FOUND',
        message: `OpenStack service endpoint '${serviceType}' not found in catalog${targetRegion ? ` for region '${targetRegion}'` : ''}`,
        service: serviceType,
        operation: 'resolveEndpoint',
        retryable: false,
      });
    }
    return resolved;
  }

  async hasService(serviceType: OpenStackServiceType, regionId?: string): Promise<boolean> {
    const session = await this.authenticate();
    return this.tryResolveEndpoint(session, serviceType, regionId) !== null;
  }

  // ==================== Compute (Nova) ====================

  async listAvailabilityZones(regionId?: string): Promise<OpenStackAvailabilityZone[]> {
    const { url } = await this.serviceUrl('compute', '/os-availability-zone', undefined, regionId);
    const data = await this.authedJsonRequest<{ availabilityZoneInfo?: unknown }>({
      method: 'GET',
      url,
      service: 'compute',
      operation: 'listAvailabilityZones',
    });
    const list = Array.isArray(data?.availabilityZoneInfo) ? data.availabilityZoneInfo : [];
    return list
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item.zoneName === 'string'))
      .map((item) => {
        const zoneState = asRecord(item.zoneState);
        const hosts = asRecord(item.hosts) ?? undefined;
        return {
          zoneName: String(item.zoneName),
          available: Boolean(zoneState?.available),
          ...(hosts ? { hosts } : {}),
        };
      });
  }

  async listFlavors(regionId?: string): Promise<OpenStackFlavor[]> {
    const session = await this.authenticate();
    const base = this.resolveEndpoint(session, 'compute', regionId);
    let nextUrl: string | null = appendQuery(base, '/flavors/detail');
    const seen = new Set<string>();
    const results: OpenStackFlavor[] = [];

    for (let page = 0; page < MAX_PAGINATION_PAGES && nextUrl; page += 1) {
      const currentUrl: string = nextUrl;
      const data = await this.authedJsonRequest<{
        flavors?: unknown;
        flavors_links?: Array<{ rel?: string; href?: string }>;
      }>({
        method: 'GET',
        url: currentUrl,
        service: 'compute',
        operation: 'listFlavors',
      });
      const rows = Array.isArray(data?.flavors) ? data.flavors : [];
      for (const rawItem of rows) {
        const item = asRecord(rawItem);
        if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
        seen.add(item.id);
        results.push({
          id: item.id,
          name: String(item.name ?? item.id),
          vcpus: readNumber(item.vcpus) ?? 0,
          ram: readNumber(item.ram) ?? 0,
          disk: readNumber(item.disk) ?? 0,
          swap: typeof item.swap === 'number' || typeof item.swap === 'string' ? item.swap : undefined,
          ephemeral: readNumber(item['OS-FLV-EXT-DATA:ephemeral']),
          isPublic:
            typeof item['os-flavor-access:is_public'] === 'boolean'
              ? item['os-flavor-access:is_public']
              : undefined,
          disabled:
            typeof item['OS-FLV-DISABLED:disabled'] === 'boolean'
              ? item['OS-FLV-DISABLED:disabled']
              : undefined,
          ...(asRecord(item.extra_specs) ? { extraSpecs: readStringMap(item.extra_specs) } : {}),
        });
      }
      const link = Array.isArray(data?.flavors_links)
        ? data.flavors_links.find((entry) => entry?.rel === 'next' && typeof entry.href === 'string')
        : undefined;
      nextUrl = link?.href && link.href !== currentUrl ? this.resolveNextLink(base, link.href, 'compute', 'listFlavors') : null;
    }

    return sortOpenStackFlavors(results);
  }

  async getComputeLimits(regionId?: string): Promise<OpenStackComputeLimits> {
    const { url } = await this.serviceUrl('compute', '/limits', undefined, regionId);
    const data = await this.authedJsonRequest<{ limits?: { absolute?: Record<string, unknown> } }>({
      method: 'GET',
      url,
      service: 'compute',
      operation: 'getComputeLimits',
    });
    const abs = asRecord(data?.limits?.absolute) ?? {};
    return {
      maxTotalCores: readNumber(abs.maxTotalCores) ?? 0,
      totalCoresUsed: readNumber(abs.totalCoresUsed) ?? 0,
      maxTotalRAMSize: readNumber(abs.maxTotalRAMSize) ?? 0,
      totalRAMUsed: readNumber(abs.totalRAMUsed) ?? 0,
      maxTotalInstances: readNumber(abs.maxTotalInstances) ?? 0,
      totalInstancesUsed: readNumber(abs.totalInstancesUsed) ?? 0,
      maxTotalKeypairs: readNumber(abs.maxTotalKeypairs),
      maxSecurityGroups: readNumber(abs.maxSecurityGroups),
      maxTotalFloatingIps: readNumber(abs.maxTotalFloatingIps),
    };
  }

  async getServer(serverId: string, regionId?: string): Promise<OpenStackServer | null> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'getServer');
    const { url } = await this.serviceUrl('compute', `/servers/${encodeURIComponent(serverId)}`, undefined, regionId);
    try {
      const data = await this.authedJsonRequest<{ server?: unknown }>({
        method: 'GET',
        url,
        service: 'compute',
        operation: 'getServer',
      });
      const server = asRecord(data?.server);
      return server ? parseServer(server) : null;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return null;
      throw error;
    }
  }

  async listServers(
    filters: {
      name?: string;
      status?: string;
      limit?: number;
      marker?: string;
      tags?: string[];
      allTenants?: boolean;
    } = {},
    regionId?: string,
  ): Promise<OpenStackServer[]> {
    const session = await this.authenticate();
    const base = this.resolveEndpoint(session, 'compute', regionId);
    let nextUrl: string | null = appendQuery(base, '/servers/detail', {
      name: filters.name,
      status: filters.status,
      limit: filters.limit,
      marker: filters.marker,
      tags: filters.tags?.length ? filters.tags.join(',') : undefined,
      all_tenants: filters.allTenants ? '1' : undefined,
    });
    const seen = new Set<string>();
    const results: OpenStackServer[] = [];

    for (let page = 0; page < MAX_PAGINATION_PAGES && nextUrl; page += 1) {
      const currentUrl: string = nextUrl;
      const data = await this.authedJsonRequest<{
        servers?: unknown;
        servers_links?: Array<{ rel?: string; href?: string }>;
      }>({
        method: 'GET',
        url: currentUrl,
        service: 'compute',
        operation: 'listServers',
      });
      const rows = Array.isArray(data?.servers) ? data.servers : [];
      for (const rawItem of rows) {
        const item = asRecord(rawItem);
        if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
        seen.add(item.id);
        results.push(parseServer(item));
      }
      const link = Array.isArray(data?.servers_links)
        ? data.servers_links.find((entry) => entry?.rel === 'next' && typeof entry.href === 'string')
        : undefined;
      nextUrl = link?.href && link.href !== currentUrl ? this.resolveNextLink(base, link.href, 'compute', 'listServers') : null;
    }

    return results;
  }

  async serverAction(
    serverId: string,
    action: OpenStackServerAction,
    options: OpenStackServerActionOptions = {},
    regionId?: string,
  ): Promise<void> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'serverAction');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/action`,
      undefined,
      regionId,
    );

    let payload: Record<string, unknown>;
    switch (action) {
      case 'os-start':
        payload = { 'os-start': null };
        break;
      case 'os-stop':
        payload = { 'os-stop': null };
        break;
      case 'reboot':
        payload = { reboot: { type: options.rebootType ?? 'SOFT' } };
        break;
      case 'shelve':
        payload = { shelve: null };
        break;
      case 'unshelve':
        payload = { unshelve: null };
        break;
      case 'rebuild': {
        if (!options.rebuild?.imageRef?.trim()) {
          throw new OpenStackRequestError({
            status: 400,
            code: 'INVALID_REBUILD_OPTIONS',
            message: 'Nova rebuild action requires rebuild.imageRef',
            service: 'compute',
            operation: 'serverAction',
            retryable: false,
          });
        }
        const normalizedUserData = options.rebuild.userData
          ? encodeNovaUserDataBase64(options.rebuild.userData)
          : undefined;
        payload = {
          rebuild: {
            imageRef: options.rebuild.imageRef.trim(),
            ...(options.rebuild.name ? { name: options.rebuild.name } : {}),
            ...(options.rebuild.adminPass ? { adminPass: options.rebuild.adminPass } : {}),
            ...(options.rebuild.metadata ? { metadata: options.rebuild.metadata } : {}),
            ...(normalizedUserData ? { user_data: normalizedUserData } : {}),
          },
        };
        break;
      }
    }

    const rebuildExtraSecrets: string[] = [];
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (action === 'rebuild') {
      // Compute API >= 2.93 supports volume-backed (BFV) rebuild with Cinder reimage as well as user_data (>= 2.57).
      headers['OpenStack-API-Version'] = 'compute 2.93';
      if (options.rebuild?.adminPass) {
        rebuildExtraSecrets.push(options.rebuild.adminPass);
      }
      if (options.rebuild?.userData) {
        const encoded = encodeNovaUserDataBase64(options.rebuild.userData);
        const collapsed = options.rebuild.userData.replace(/\s+/g, ' ').trim();
        rebuildExtraSecrets.push(options.rebuild.userData, encoded);
        if (collapsed && collapsed !== options.rebuild.userData) {
          rebuildExtraSecrets.push(collapsed);
        }
      }
    }

    try {
      const response = await this.authedRequest({
        method: 'POST',
        url,
        headers,
        body: JSON.stringify(payload),
        service: 'compute',
        operation: `serverAction:${action}`,
        ...(rebuildExtraSecrets.length ? { extraSecrets: rebuildExtraSecrets } : {}),
      });
      void response.body?.cancel();
    } catch (error) {
      if (
        action === 'rebuild' &&
        error instanceof OpenStackRequestError &&
        error.status === 406
      ) {
        // Older Nova clusters (< 2.93) reject 2.93 with 406 Not Acceptable; fall back to 2.57 (for user_data) or default.
        const fallbackHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        if (options.rebuild?.userData) {
          fallbackHeaders['OpenStack-API-Version'] = 'compute 2.57';
        }
        const fallbackResponse = await this.authedRequest({
          method: 'POST',
          url,
          headers: fallbackHeaders,
          body: JSON.stringify(payload),
          service: 'compute',
          operation: `serverAction:${action}`,
          ...(rebuildExtraSecrets.length ? { extraSecrets: rebuildExtraSecrets } : {}),
        });
        void fallbackResponse.body?.cancel();
        return;
      }
      throw error;
    }
  }

  async createServerImage(
    serverId: string,
    input: { name: string; metadata?: Record<string, string> },
    regionId?: string,
  ): Promise<OpenStackCreateImageResult> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'createServerImage');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/action`,
      undefined,
      regionId,
    );
    const response = await this.authedRequest({
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/json',
        'OpenStack-API-Version': 'compute 2.45',
      },
      body: JSON.stringify({
        createImage: {
          name: input.name,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
      }),
      service: 'compute',
      operation: 'createServerImage',
    });

    const location = response.headers.get('location') ?? undefined;
    const text = await response.text();
    let imageId: string | undefined;
    if (text.trim()) {
      try {
        const parsed = asRecord(JSON.parse(text));
        if (parsed && typeof parsed.image_id === 'string' && parsed.image_id.trim()) {
          imageId = parsed.image_id.trim();
        }
      } catch {
        // Older Nova microversions return empty body with Location header.
      }
    }
    if (!imageId && location) {
      const segment = location.replace(/\/+$/, '').split('/').pop()?.trim();
      if (segment && isOpenStackIdentifier(segment)) {
        imageId = segment;
      }
    }
    if (!imageId) {
      throw new OpenStackRequestError({
        status: response.status,
        code: 'INVALID_CREATE_IMAGE_RESPONSE',
        message: 'Nova createImage did not return image_id or valid Location header',
        service: 'compute',
        operation: 'createServerImage',
        requestId: readSafeRequestId(response.headers, this.secrets),
        retryable: false,
      });
    }
    return { imageId, ...(location ? { location } : {}) };
  }

  async createNoVncConsole(serverId: string, regionId?: string): Promise<OpenStackNoVncConsole> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'createNoVncConsole');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/remote-consoles`,
      undefined,
      regionId,
    );
    const data = await this.authedJsonRequest<{ remote_console?: Record<string, unknown> }>({
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/json',
        'OpenStack-API-Version': 'compute 2.6',
      },
      body: JSON.stringify({
        remote_console: {
          protocol: 'vnc',
          type: 'novnc',
        },
      }),
      service: 'compute',
      operation: 'createNoVncConsole',
    });
    const consoleObj = asRecord(data?.remote_console);
    const rawUrl = readString(consoleObj?.url);
    if (!rawUrl) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'INVALID_CONSOLE_RESPONSE',
        message: 'Nova remote-consoles response missing console URL',
        service: 'compute',
        operation: 'createNoVncConsole',
        retryable: false,
      });
    }
    return {
      type: readString(consoleObj?.type) ?? 'novnc',
      protocol: readString(consoleObj?.protocol) ?? 'vnc',
      url: rewriteNoVncConsoleUrl(rawUrl, this.config.novncPublicBaseUrl),
    };
  }

  async listServerVolumeAttachments(
    serverId: string,
    regionId?: string,
  ): Promise<OpenStackVolumeAttachment[]> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'listServerVolumeAttachments');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/os-volume_attachments`,
      undefined,
      regionId,
    );
    const data = await this.authedJsonRequest<{ volumeAttachments?: unknown }>({
      method: 'GET',
      url,
      service: 'compute',
      operation: 'listServerVolumeAttachments',
    });
    const rows = Array.isArray(data?.volumeAttachments) ? data.volumeAttachments : [];
    return rows
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => ({
        id: String(item.id ?? ''),
        volumeId: String(item.volumeId ?? item.volume_id ?? ''),
        serverId: String(item.serverId ?? item.server_id ?? serverId),
        device: readString(item.device),
        deleteOnTermination:
          typeof item.delete_on_termination === 'boolean' ? item.delete_on_termination : undefined,
        tag: typeof item.tag === 'string' ? item.tag : null,
      }));
  }

  async createServer(
    input: {
      name: string;
      imageRef: string;
      flavorRef: string;
      availabilityZone?: string;
      keyName?: string;
      networks: Array<{ port?: string; uuid?: string }>;
      metadata?: Record<string, string>;
      userDataBase64?: string;
      configDrive?: boolean;
      schedulerHints?: { group?: string };
    },
    regionId?: string,
  ): Promise<{ id: string; adminPass?: string }> {
    const { url } = await this.serviceUrl('compute', '/servers', undefined, regionId);
    const serverBody: Record<string, unknown> = {
      name: input.name,
      imageRef: input.imageRef,
      flavorRef: input.flavorRef,
      networks: input.networks,
      ...(input.availabilityZone ? { availability_zone: input.availabilityZone } : {}),
      ...(input.keyName ? { key_name: input.keyName } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.userDataBase64 ? { user_data: input.userDataBase64 } : {}),
      ...(input.configDrive !== undefined ? { config_drive: input.configDrive } : {}),
    };
    const payload: Record<string, unknown> = {
      server: serverBody,
      ...(input.schedulerHints?.group ? { 'os:scheduler_hints': { group: input.schedulerHints.group } } : {}),
    };
    const data = await this.authedJsonRequest<{ server?: { id?: string; adminPass?: string } }>({
      method: 'POST',
      url,
      body: JSON.stringify(payload),
      service: 'compute',
      operation: 'createServer',
    });
    const id = readString(data?.server?.id);
    if (!id) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_SERVER_ID',
        message: 'Nova createServer response missing server.id',
        service: 'compute',
        operation: 'createServer',
        retryable: false,
      });
    }
    return { id, ...(data?.server?.adminPass ? { adminPass: data.server.adminPass } : {}) };
  }

  async attachServerInterface(
    serverId: string,
    portId: string,
    regionId?: string,
  ): Promise<{ portId: string; macAddr: string; netId?: string }> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'attachServerInterface');
    this.assertPathSegment(portId, 'portId', 'compute', 'attachServerInterface');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/os-interface`,
      undefined,
      regionId,
    );
    const data = await this.authedJsonRequest<{ interfaceAttachment?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({ interfaceAttachment: { port_id: portId } }),
      service: 'compute',
      operation: 'attachServerInterface',
    });
    const attachment = asRecord(data?.interfaceAttachment) ?? {};
    return {
      portId: readString(attachment.port_id) ?? portId,
      macAddr: readString(attachment.mac_addr) ?? '',
      netId: readString(attachment.net_id),
    };
  }

  async detachServerInterface(
    serverId: string,
    portId: string,
    options: OpenStackDeleteOptions = {},
  ): Promise<void> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'detachServerInterface');
    this.assertPathSegment(portId, 'portId', 'compute', 'detachServerInterface');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}/os-interface/${encodeURIComponent(portId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'compute', 'detachServerInterface', options.ignoreNotFound);
  }

  async deleteServer(serverId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(serverId, 'serverId', 'compute', 'deleteServer');
    const { url } = await this.serviceUrl(
      'compute',
      `/servers/${encodeURIComponent(serverId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'compute', 'deleteServer', options.ignoreNotFound);
  }

  // ==================== Network (Neutron) ====================

  async listExternalNetworks(regionId?: string): Promise<OpenStackNetwork[]> {
    return this.listNetworks({ 'router:external': true }, regionId);
  }

  async listNetworks(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackNetwork[]> {
    const { url, base } = await this.neutronUrl('/networks', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listNetworks',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'networks',
      linksKey: 'networks_links',
      parse: parseNetwork,
    });
  }

  async listSubnets(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackSubnet[]> {
    const { url, base } = await this.neutronUrl('/subnets', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listSubnets',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'subnets',
      linksKey: 'subnets_links',
      parse: parseSubnet,
    });
  }

  async listPorts(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackPort[]> {
    const { url, base } = await this.neutronUrl('/ports', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listPorts',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'ports',
      linksKey: 'ports_links',
      parse: parsePort,
    });
  }

  async listRouters(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackRouter[]> {
    const { url, base } = await this.neutronUrl('/routers', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listRouters',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'routers',
      linksKey: 'routers_links',
      parse: parseRouter,
    });
  }

  async listFloatingIps(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackFloatingIp[]> {
    const { url, base } = await this.neutronUrl('/floatingips', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listFloatingIps',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'floatingips',
      linksKey: 'floatingips_links',
      parse: parseFloatingIp,
    });
  }

  async listPortForwardings(floatingIpId: string, regionId?: string): Promise<OpenStackPortForwarding[]> {
    this.assertPathSegment(floatingIpId, 'floatingIpId', 'network', 'listPortForwardings');
    const { url } = await this.neutronUrl(
      `/floatingips/${encodeURIComponent(floatingIpId)}/port_forwardings`,
      undefined,
      regionId,
    );
    const data = await this.authedJsonRequest<{ port_forwardings?: unknown }>({
      method: 'GET',
      url,
      service: 'network',
      operation: 'listPortForwardings',
    });
    return (Array.isArray(data?.port_forwardings) ? data.port_forwardings : [])
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map(parsePortForwarding);
  }

  async listSecurityGroups(
    filters: Record<string, string | boolean | undefined> = {},
    regionId?: string,
  ): Promise<OpenStackSecurityGroup[]> {
    const { url, base } = await this.neutronUrl('/security-groups', filters, regionId);
    return this.listPaginatedCollection({
      service: 'network',
      operation: 'listSecurityGroups',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'security_groups',
      linksKey: 'security_groups_links',
      parse: parseSecurityGroup,
    });
  }

  async hasExtension(alias: string, regionId?: string): Promise<boolean> {
    this.assertPathSegment(alias, 'alias', 'network', 'hasExtension');
    const { url } = await this.neutronUrl(
      `/extensions/${encodeURIComponent(alias)}`,
      undefined,
      regionId,
    );
    try {
      await this.authedJsonRequest<{ extension?: unknown }>({
        method: 'GET',
        url,
        service: 'network',
        operation: 'hasExtension',
      });
      return true;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return false;
      throw error;
    }
  }

  async getNetworkQuotaDetails(
    regionId?: string,
    projectId?: string,
  ): Promise<OpenStackNetworkQuotaDetails> {
    const session = await this.authenticate();
    const resolvedProjectId = (projectId ?? this.config.projectId ?? session.projectId).trim();
    this.assertPathSegment(resolvedProjectId, 'projectId', 'network', 'getNetworkQuotaDetails');

    const parseQuotaDetail = (entry: unknown): OpenStackQuotaUsage => {
      const record = asRecord(entry);
      if (record) {
        return {
          limit: readNumber(record.limit) ?? -1,
          used: readNumber(record.used) ?? 0,
          reserved: readNumber(record.reserved) ?? 0,
        };
      }
      return {
        limit: readNumber(entry) ?? -1,
        used: 0,
        reserved: 0,
      };
    };

    try {
      const { url } = await this.neutronUrl(
        `/quotas/${encodeURIComponent(resolvedProjectId)}/details.json`,
        undefined,
        regionId,
      );
      const data = await this.authedJsonRequest<{ quota?: Record<string, unknown> }>({
        method: 'GET',
        url,
        service: 'network',
        operation: 'getNetworkQuotaDetails',
      });
      const quota = asRecord(data?.quota) ?? {};
      return {
        router: parseQuotaDetail(quota.router),
        network: parseQuotaDetail(quota.network),
        subnet: parseQuotaDetail(quota.subnet),
        port: parseQuotaDetail(quota.port),
        floatingip: parseQuotaDetail(quota.floatingip),
        securityGroup: parseQuotaDetail(quota.security_group),
        securityGroupRule: parseQuotaDetail(quota.security_group_rule),
      };
    } catch (error) {
      if (!(error instanceof OpenStackRequestError) || ![403, 404, 405, 501].includes(error.status)) {
        throw error;
      }
    }

    // Fallback for Neutron deployments without the `quota_details` extension:
    // read base quota limits and count current project-owned resources.
    const { url: fallbackUrl } = await this.neutronUrl(
      `/quotas/${encodeURIComponent(resolvedProjectId)}`,
      undefined,
      regionId,
    );
    const projectFilter = { project_id: resolvedProjectId };
    const [quotaResp, routers, networks, subnets, ports, floatingIps, securityGroups] =
      await Promise.all([
        this.authedJsonRequest<{ quota?: Record<string, unknown> }>({
          method: 'GET',
          url: fallbackUrl,
          service: 'network',
          operation: 'getNetworkQuotas',
        }),
        this.listRouters(projectFilter, regionId),
        this.listNetworks(projectFilter, regionId),
        this.listSubnets(projectFilter, regionId),
        this.listPorts(projectFilter, regionId),
        this.listFloatingIps(projectFilter, regionId),
        this.listSecurityGroups(projectFilter, regionId),
      ]);

    const quota = asRecord(quotaResp?.quota) ?? {};
    const scoped = <T extends { projectId?: string }>(items: T[]) =>
      items.filter((item) => !item.projectId || item.projectId === resolvedProjectId);

    const projectRouters = scoped(routers);
    const projectNetworks = scoped(networks);
    const projectSubnets = scoped(subnets);
    const projectPorts = scoped(ports);
    const projectFloatingIps = scoped(floatingIps);
    const projectSecurityGroups = scoped(securityGroups);
    const projectSecurityGroupRuleCount = projectSecurityGroups.reduce(
      (sum, sg) => sum + sg.securityGroupRules.length,
      0,
    );

    const makeUsage = (key: string, used: number): OpenStackQuotaUsage => ({
      limit: readNumber(quota[key]) ?? -1,
      used,
      reserved: 0,
    });

    return {
      router: makeUsage('router', projectRouters.length),
      network: makeUsage('network', projectNetworks.length),
      subnet: makeUsage('subnet', projectSubnets.length),
      port: makeUsage('port', projectPorts.length),
      floatingip: makeUsage('floatingip', projectFloatingIps.length),
      securityGroup: makeUsage('security_group', projectSecurityGroups.length),
      securityGroupRule: makeUsage('security_group_rule', projectSecurityGroupRuleCount),
    };
  }

  async deletePortForwarding(
    floatingIpId: string,
    portForwardingId: string,
    options: OpenStackDeleteOptions = {},
  ): Promise<void> {
    this.assertPathSegment(floatingIpId, 'floatingIpId', 'network', 'deletePortForwarding');
    this.assertPathSegment(portForwardingId, 'portForwardingId', 'network', 'deletePortForwarding');
    const { url } = await this.neutronUrl(
      `/floatingips/${encodeURIComponent(floatingIpId)}/port_forwardings/${encodeURIComponent(portForwardingId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deletePortForwarding', options.ignoreNotFound);
  }

  async createFloatingIp(
    input: {
      floatingNetworkId: string;
      portId?: string;
      fixedIpAddress?: string;
      description?: string;
    },
    regionId?: string,
  ): Promise<OpenStackFloatingIp> {
    const { url } = await this.neutronUrl('/floatingips', undefined, regionId);
    const payload: Record<string, unknown> = {
      floating_network_id: input.floatingNetworkId,
      ...(input.portId ? { port_id: input.portId } : {}),
      ...(input.fixedIpAddress ? { fixed_ip_address: input.fixedIpAddress } : {}),
      ...(input.description ? { description: input.description } : {}),
    };
    const data = await this.authedJsonRequest<{ floatingip?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({ floatingip: payload }),
      service: 'network',
      operation: 'createFloatingIp',
    });
    const raw = asRecord(data?.floatingip);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_FLOATING_IP_ID',
        message: 'Neutron createFloatingIp response missing floatingip.id',
        service: 'network',
        operation: 'createFloatingIp',
        retryable: false,
      });
    }
    return parseFloatingIp(raw);
  }

  async deleteFloatingIp(floatingIpId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(floatingIpId, 'floatingIpId', 'network', 'deleteFloatingIp');
    const { url } = await this.neutronUrl(
      `/floatingips/${encodeURIComponent(floatingIpId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deleteFloatingIp', options.ignoreNotFound);
  }

  async removeRouterInterface(
    routerId: string,
    target: { subnetId?: string; portId?: string },
    options: OpenStackDeleteOptions = {},
  ): Promise<void> {
    this.assertPathSegment(routerId, 'routerId', 'network', 'removeRouterInterface');
    if (!target.subnetId && !target.portId) {
      throw new OpenStackRequestError({
        status: 400,
        code: 'INVALID_ROUTER_INTERFACE',
        message: 'removeRouterInterface requires subnetId or portId',
        service: 'network',
        operation: 'removeRouterInterface',
        retryable: false,
      });
    }
    const { url } = await this.neutronUrl(
      `/routers/${encodeURIComponent(routerId)}/remove_router_interface`,
      undefined,
      options.regionId,
    );
    try {
      const response = await this.authedRequest({
        method: 'PUT',
        url,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(target.subnetId ? { subnet_id: target.subnetId } : {}),
          ...(target.portId ? { port_id: target.portId } : {}),
        }),
        service: 'network',
        operation: 'removeRouterInterface',
      });
      void response.body?.cancel();
    } catch (error) {
      if (options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  async deleteRouter(routerId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(routerId, 'routerId', 'network', 'deleteRouter');
    const { url } = await this.neutronUrl(
      `/routers/${encodeURIComponent(routerId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deleteRouter', options.ignoreNotFound);
  }

  async createNetwork(
    input: { name: string; description?: string; adminStateUp?: boolean },
    regionId?: string,
  ): Promise<OpenStackNetwork> {
    const { url } = await this.neutronUrl('/networks', undefined, regionId);
    const data = await this.authedJsonRequest<{ network?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({
        network: {
          name: input.name,
          admin_state_up: input.adminStateUp ?? true,
          ...(input.description ? { description: input.description } : {}),
        },
      }),
      service: 'network',
      operation: 'createNetwork',
    });
    const raw = asRecord(data?.network);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_NETWORK_ID',
        message: 'Neutron createNetwork response missing network.id',
        service: 'network',
        operation: 'createNetwork',
        retryable: false,
      });
    }
    return parseNetwork(raw);
  }

  async createSubnet(
    input: {
      name: string;
      networkId: string;
      cidr: string;
      ipVersion?: number;
      enableDhcp?: boolean;
      dnsNameservers?: string[];
      description?: string;
    },
    regionId?: string,
  ): Promise<OpenStackSubnet> {
    const { url } = await this.neutronUrl('/subnets', undefined, regionId);
    const data = await this.authedJsonRequest<{ subnet?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({
        subnet: {
          name: input.name,
          network_id: input.networkId,
          cidr: input.cidr,
          ip_version: input.ipVersion ?? 4,
          enable_dhcp: input.enableDhcp ?? true,
          ...(input.dnsNameservers?.length ? { dns_nameservers: input.dnsNameservers } : {}),
          ...(input.description ? { description: input.description } : {}),
        },
      }),
      service: 'network',
      operation: 'createSubnet',
    });
    const raw = asRecord(data?.subnet);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_SUBNET_ID',
        message: 'Neutron createSubnet response missing subnet.id',
        service: 'network',
        operation: 'createSubnet',
        retryable: false,
      });
    }
    return parseSubnet(raw);
  }

  async createSecurityGroup(
    input: { name: string; description?: string },
    regionId?: string,
  ): Promise<OpenStackSecurityGroup> {
    const { url } = await this.neutronUrl('/security-groups', undefined, regionId);
    const data = await this.authedJsonRequest<{ security_group?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({
        security_group: {
          name: input.name,
          ...(input.description ? { description: input.description } : {}),
        },
      }),
      service: 'network',
      operation: 'createSecurityGroup',
    });
    const raw = asRecord(data?.security_group);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_SECURITY_GROUP_ID',
        message: 'Neutron createSecurityGroup response missing security_group.id',
        service: 'network',
        operation: 'createSecurityGroup',
        retryable: false,
      });
    }
    return parseSecurityGroup(raw);
  }

  async createSecurityGroupRule(
    input: {
      securityGroupId: string;
      direction: 'ingress' | 'egress';
      ethertype?: 'IPv4' | 'IPv6';
      protocol?: string;
      portRangeMin?: number;
      portRangeMax?: number;
      remoteIpPrefix?: string;
      description?: string;
    },
    regionId?: string,
  ): Promise<Record<string, unknown>> {
    const { url } = await this.neutronUrl('/security-group-rules', undefined, regionId);
    const data = await this.authedJsonRequest<{ security_group_rule?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({
        security_group_rule: {
          security_group_id: input.securityGroupId,
          direction: input.direction,
          ethertype: input.ethertype ?? 'IPv4',
          ...(input.protocol ? { protocol: input.protocol } : {}),
          ...(input.portRangeMin !== undefined ? { port_range_min: input.portRangeMin } : {}),
          ...(input.portRangeMax !== undefined ? { port_range_max: input.portRangeMax } : {}),
          ...(input.remoteIpPrefix ? { remote_ip_prefix: input.remoteIpPrefix } : {}),
          ...(input.description ? { description: input.description } : {}),
        },
      }),
      service: 'network',
      operation: 'createSecurityGroupRule',
    });
    return asRecord(data?.security_group_rule) ?? {};
  }

  async createRouter(
    input: { name: string; externalNetworkId?: string; description?: string },
    regionId?: string,
  ): Promise<OpenStackRouter> {
    const { url } = await this.neutronUrl('/routers', undefined, regionId);
    const data = await this.authedJsonRequest<{ router?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({
        router: {
          name: input.name,
          admin_state_up: true,
          ...(input.description ? { description: input.description } : {}),
          ...(input.externalNetworkId
            ? { external_gateway_info: { network_id: input.externalNetworkId } }
            : {}),
        },
      }),
      service: 'network',
      operation: 'createRouter',
    });
    const raw = asRecord(data?.router);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_ROUTER_ID',
        message: 'Neutron createRouter response missing router.id',
        service: 'network',
        operation: 'createRouter',
        retryable: false,
      });
    }
    return parseRouter(raw);
  }

  async addRouterInterface(
    routerId: string,
    target: { subnetId?: string; portId?: string },
    regionId?: string,
  ): Promise<void> {
    this.assertPathSegment(routerId, 'routerId', 'network', 'addRouterInterface');
    const { url } = await this.neutronUrl(
      `/routers/${encodeURIComponent(routerId)}/add_router_interface`,
      undefined,
      regionId,
    );
    const response = await this.authedRequest({
      method: 'PUT',
      url,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(target.subnetId ? { subnet_id: target.subnetId } : {}),
        ...(target.portId ? { port_id: target.portId } : {}),
      }),
      service: 'network',
      operation: 'addRouterInterface',
    });
    void response.body?.cancel();
  }

  async createPort(
    input: {
      name: string;
      networkId: string;
      subnetId?: string;
      ipAddress?: string;
      securityGroups?: string[];
      description?: string;
      adminStateUp?: boolean;
    },
    regionId?: string,
  ): Promise<OpenStackPort> {
    const { url } = await this.neutronUrl('/ports', undefined, regionId);
    const portPayload: Record<string, unknown> = {
      name: input.name,
      network_id: input.networkId,
      admin_state_up: input.adminStateUp ?? true,
      ...(input.description ? { description: input.description } : {}),
      ...(input.securityGroups ? { security_groups: input.securityGroups } : {}),
      ...(input.subnetId
        ? {
            fixed_ips: [
              {
                subnet_id: input.subnetId,
                ...(input.ipAddress ? { ip_address: input.ipAddress } : {}),
              },
            ],
          }
        : {}),
    };
    const data = await this.authedJsonRequest<{ port?: Record<string, unknown> }>({
      method: 'POST',
      url,
      body: JSON.stringify({ port: portPayload }),
      service: 'network',
      operation: 'createPort',
    });
    const raw = asRecord(data?.port);
    if (!raw || !readString(raw.id)) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'MISSING_PORT_ID',
        message: 'Neutron createPort response missing port.id',
        service: 'network',
        operation: 'createPort',
        retryable: false,
      });
    }
    return parsePort(raw);
  }

  async deletePort(portId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(portId, 'portId', 'network', 'deletePort');
    const { url } = await this.neutronUrl(
      `/ports/${encodeURIComponent(portId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deletePort', options.ignoreNotFound);
  }

  async deleteSubnet(subnetId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(subnetId, 'subnetId', 'network', 'deleteSubnet');
    const { url } = await this.neutronUrl(
      `/subnets/${encodeURIComponent(subnetId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deleteSubnet', options.ignoreNotFound);
  }

  async deleteNetwork(networkId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(networkId, 'networkId', 'network', 'deleteNetwork');
    const { url } = await this.neutronUrl(
      `/networks/${encodeURIComponent(networkId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deleteNetwork', options.ignoreNotFound);
  }

  async deleteSecurityGroup(
    securityGroupId: string,
    options: OpenStackDeleteOptions = {},
  ): Promise<void> {
    this.assertPathSegment(securityGroupId, 'securityGroupId', 'network', 'deleteSecurityGroup');
    const { url } = await this.neutronUrl(
      `/security-groups/${encodeURIComponent(securityGroupId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'network', 'deleteSecurityGroup', options.ignoreNotFound);
  }

  // ==================== Image (Glance v2) ====================

  async listImages(
    filters: {
      visibility?: string;
      status?: string;
      owner?: string;
      name?: string;
      tag?: string;
      limit?: number;
      maxPages?: number;
    } = {},
    regionId?: string,
  ): Promise<OpenStackImage[]> {
    const session = await this.authenticate();
    const rawBase = this.resolveEndpoint(session, 'image', regionId);
    const base = ensureVersionedBaseUrl(rawBase, 'v2');
    const maxPages = Math.max(1, Math.min(filters.maxPages ?? MAX_PAGINATION_PAGES, MAX_PAGINATION_PAGES));

    let nextUrl: string | null = appendQuery(base, '/images', {
      visibility: filters.visibility,
      status: filters.status,
      owner: filters.owner,
      name: filters.name,
      tag: filters.tag,
      limit: filters.limit,
    });
    const seen = new Set<string>();
    const results: OpenStackImage[] = [];

    for (let page = 0; page < maxPages && nextUrl; page += 1) {
      const currentUrl: string = nextUrl;
      const data = await this.authedJsonRequest<{ images?: unknown; next?: unknown }>({
        method: 'GET',
        url: currentUrl,
        service: 'image',
        operation: 'listImages',
      });
      const rows = Array.isArray(data?.images) ? data.images : [];
      for (const rawItem of rows) {
        const item = asRecord(rawItem);
        if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
        seen.add(item.id);
        results.push(parseImage(item));
      }
      const nextRaw = typeof data?.next === 'string' && data.next.trim() ? data.next.trim() : null;
      const resolvedNext = nextRaw ? this.resolveNextLink(rawBase, nextRaw, 'image', 'listImages') : null;
      nextUrl = resolvedNext && resolvedNext !== currentUrl ? resolvedNext : null;
    }

    return results;
  }

  async getImage(imageId: string, regionId?: string): Promise<OpenStackImage | null> {
    this.assertPathSegment(imageId, 'imageId', 'image', 'getImage');
    const { url } = await this.glanceUrl(`/images/${encodeURIComponent(imageId)}`, undefined, regionId);
    try {
      const data = await this.authedJsonRequest<Record<string, unknown>>({
        method: 'GET',
        url,
        service: 'image',
        operation: 'getImage',
      });
      return data ? parseImage(data) : null;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return null;
      throw error;
    }
  }

  async createImageRecord(
    input: OpenStackCreateImageInput,
    regionId?: string,
  ): Promise<OpenStackImage> {
    const { url } = await this.glanceUrl('/images', undefined, regionId);
    const payload: Record<string, unknown> = {
      name: input.name,
      disk_format: input.diskFormat,
      container_format: input.containerFormat ?? 'bare',
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.minDisk !== undefined ? { min_disk: input.minDisk } : {}),
      ...(input.minRam !== undefined ? { min_ram: input.minRam } : {}),
      ...(input.osType ? { os_type: input.osType } : {}),
      ...(input.osDistro ? { os_distro: input.osDistro } : {}),
      ...(input.architecture ? { architecture: input.architecture } : {}),
      ...(input.hwFirmwareType ? { hw_firmware_type: input.hwFirmwareType } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(input.properties ?? {}),
    };
    const data = await this.authedJsonRequest<Record<string, unknown>>({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      service: 'image',
      operation: 'createImageRecord',
    });
    return parseImage(data);
  }

  async uploadImageDataStream(
    imageId: string,
    data: OpenStackUploadStreamData,
    options: { contentLength?: number; regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
  ): Promise<void> {
    this.assertPathSegment(imageId, 'imageId', 'image', 'uploadImageDataStream');
    const { url } = await this.glanceUrl(
      `/images/${encodeURIComponent(imageId)}/file`,
      undefined,
      options.regionId,
    );
    const response = await this.authedRequest({
      method: 'PUT',
      url,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(options.contentLength !== undefined
          ? { 'Content-Length': String(options.contentLength) }
          : {}),
      },
      body: data,
      timeoutMs: options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS,
      abortSignal: options.abortSignal,
      service: 'image',
      operation: 'uploadImageDataStream',
      allow401Retry: data instanceof Uint8Array || Buffer.isBuffer(data),
    });
    void response.body?.cancel();
  }

  async updateImageProperties(
    imageId: string,
    properties: Record<string, string | null>,
    regionId?: string,
  ): Promise<OpenStackImage> {
    this.assertPathSegment(imageId, 'imageId', 'image', 'updateImageProperties');
    const entries = Object.entries(properties);
    if (entries.length === 0) {
      const current = await this.getImage(imageId, regionId);
      if (!current) {
        throw new OpenStackRequestError({
          status: 404,
          code: 'IMAGE_NOT_FOUND',
          message: 'OpenStack Glance image not found',
          service: 'image',
          operation: 'updateImageProperties',
          retryable: false,
        });
      }
      return current;
    }

    const current = await this.getImage(imageId, regionId);
    if (!current) {
      throw new OpenStackRequestError({
        status: 404,
        code: 'IMAGE_NOT_FOUND',
        message: 'OpenStack Glance image not found',
        service: 'image',
        operation: 'updateImageProperties',
        retryable: false,
      });
    }

    const existingKeys = new Set<string>(Object.keys(current.properties));
    if (current.osType) existingKeys.add('os_type');
    if (current.osDistro) existingKeys.add('os_distro');
    if (current.architecture) existingKeys.add('architecture');
    if (current.hwFirmwareType) existingKeys.add('hw_firmware_type');

    const patchOps: Array<{ op: 'add' | 'replace' | 'remove'; path: string; value?: string }> = [];
    for (const [key, value] of entries) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
        throw new OpenStackRequestError({
          status: 400,
          code: 'INVALID_IMAGE_PROPERTY',
          message: `Invalid Glance image property name: ${key}`,
          service: 'image',
          operation: 'updateImageProperties',
          retryable: false,
        });
      }
      if (value === null) {
        if (existingKeys.has(key)) {
          patchOps.push({ op: 'remove', path: `/${key}` });
        }
      } else {
        patchOps.push({
          op: existingKeys.has(key) ? 'replace' : 'add',
          path: `/${key}`,
          value,
        });
      }
    }

    if (patchOps.length === 0) {
      return current;
    }

    const { url } = await this.glanceUrl(`/images/${encodeURIComponent(imageId)}`, undefined, regionId);
    const data = await this.authedJsonRequest<Record<string, unknown>>({
      method: 'PATCH',
      url,
      headers: { 'Content-Type': 'application/openstack-images-v2.1-json-patch' },
      body: JSON.stringify(patchOps),
      service: 'image',
      operation: 'updateImageProperties',
    });
    return parseImage(data);
  }

  async deleteImage(imageId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(imageId, 'imageId', 'image', 'deleteImage');
    const { url } = await this.glanceUrl(
      `/images/${encodeURIComponent(imageId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'image', 'deleteImage', options.ignoreNotFound);
  }

  // ==================== Volume (Cinder v3) ====================

  async getVolumeLimits(regionId?: string): Promise<OpenStackVolumeLimits> {
    const { url } = await this.serviceUrl('volumev3', '/limits', undefined, regionId);
    const data = await this.authedJsonRequest<{ limits?: { absolute?: Record<string, unknown> } }>({
      method: 'GET',
      url,
      service: 'volumev3',
      operation: 'getVolumeLimits',
    });
    const abs = asRecord(data?.limits?.absolute) ?? {};
    return {
      maxTotalVolumes: readNumber(abs.maxTotalVolumes) ?? -1,
      totalVolumesUsed: readNumber(abs.totalVolumesUsed) ?? 0,
      maxTotalVolumeGigabytes: readNumber(abs.maxTotalVolumeGigabytes) ?? -1,
      totalGigabytesUsed: readNumber(abs.totalGigabytesUsed) ?? 0,
      maxTotalSnapshots: readNumber(abs.maxTotalSnapshots),
      totalSnapshotsUsed: readNumber(abs.totalSnapshotsUsed),
    };
  }

  async checkObjectStoreEndpoint(regionId?: string): Promise<{ configured: boolean; available: boolean }> {
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const overrideUrl = this.config.endpointOverrides?.objectStore?.trim();
    if (overrideUrl) {
      const parsed = this.validateCatalogEndpointUrl(overrideUrl);
      if (!parsed) {
        throw new OpenStackRequestError({
          status: 400,
          code: 'INVALID_ENDPOINT_OVERRIDE',
          message: 'OpenStack endpointOverrides.objectStore is invalid or targets a blocked metadata host',
          service: 'object-store',
          operation: 'checkObjectStoreEndpoint',
          retryable: false,
        });
      }
      if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
        throw new OpenStackRequestError({
          status: 400,
          code: 'ENDPOINT_HTTPS_DOWNGRADE',
          message: 'OpenStack endpointOverrides.objectStore refuses HTTP downgrade when authUrl uses HTTPS',
          service: 'object-store',
          operation: 'checkObjectStoreEndpoint',
          retryable: false,
        });
      }
      const response = await this.authedRequest({
        method: 'HEAD',
        url: overrideUrl.replace(/\/+$/, ''),
        service: 'object-store',
        operation: 'checkObjectStoreEndpoint',
      });
      void response.body?.cancel();
      return { configured: true, available: true };
    }
    const session = await this.authenticate();
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const swiftServices = session.catalog.filter((svc) => svc.type === 'object-store');
    if (swiftServices.length === 0) {
      return { configured: false, available: true };
    }
    const endpoints = swiftServices.flatMap((svc) => svc.endpoints);
    const regionMatched = targetRegion
      ? endpoints.filter((ep) => (ep.region_id ?? ep.region) === targetRegion)
      : endpoints;
    const interfaceOrder =
      this.config.endpointInterface === 'internal' ? ['internal', 'public'] : ['public', 'internal'];
    let targetUrl: string | null = null;
    for (const iface of interfaceOrder) {
      const candidate = regionMatched.find((ep) => ep.interface === iface && ep.url.trim());
      if (candidate) {
        const parsed = this.validateCatalogEndpointUrl(candidate.url);
        if (!parsed) continue;
        if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
          throw new OpenStackRequestError({
            status: 502,
            code: 'ENDPOINT_HTTPS_DOWNGRADE',
            message: 'OpenStack object-store catalog endpoint refuses HTTP downgrade when authUrl uses HTTPS',
            service: 'object-store',
            operation: 'checkObjectStoreEndpoint',
            retryable: false,
          });
        }
        targetUrl = candidate.url.trim().replace(/\/+$/, '');
        break;
      }
    }
    if (!targetUrl) {
      return { configured: false, available: true };
    }
    const response = await this.authedRequest({
      method: 'HEAD',
      url: targetUrl,
      service: 'object-store',
      operation: 'checkObjectStoreEndpoint',
    });
    void response.body?.cancel();
    return { configured: true, available: true };
  }
  async getVolume(volumeId: string, regionId?: string): Promise<OpenStackVolume | null> {
    this.assertPathSegment(volumeId, 'volumeId', 'volumev3', 'getVolume');
    const { url } = await this.serviceUrl(
      'volumev3',
      `/volumes/${encodeURIComponent(volumeId)}`,
      undefined,
      regionId,
    );
    try {
      const data = await this.authedJsonRequest<{ volume?: unknown }>({
        method: 'GET',
        url,
        service: 'volumev3',
        operation: 'getVolume',
      });
      const vol = asRecord(data?.volume);
      return vol ? parseVolume(vol) : null;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return null;
      throw error;
    }
  }

  async listVolumes(
    filters: { name?: string; status?: string; limit?: number; marker?: string } = {},
    regionId?: string,
  ): Promise<OpenStackVolume[]> {
    const { url, base } = await this.serviceUrl(
      'volumev3',
      '/volumes/detail',
      {
        name: filters.name,
        status: filters.status,
        limit: filters.limit,
        marker: filters.marker,
      },
      regionId,
    );
    return this.listPaginatedCollection({
      service: 'volumev3',
      operation: 'listVolumes',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'volumes',
      linksKey: 'volumes_links',
      parse: parseVolume,
    });
  }

  async listSnapshots(
    filters: { volumeId?: string; status?: string; name?: string; limit?: number; marker?: string } = {},
    regionId?: string,
  ): Promise<OpenStackSnapshot[]> {
    const { url, base } = await this.serviceUrl(
      'volumev3',
      '/snapshots/detail',
      {
        volume_id: filters.volumeId,
        status: filters.status,
        name: filters.name,
        limit: filters.limit,
        marker: filters.marker,
      },
      regionId,
    );
    return this.listPaginatedCollection({
      service: 'volumev3',
      operation: 'listSnapshots',
      baseUrl: base,
      initialUrl: url,
      itemsKey: 'snapshots',
      linksKey: 'snapshots_links',
      parse: parseSnapshot,
    });
  }

  async getSnapshot(snapshotId: string, regionId?: string): Promise<OpenStackSnapshot | null> {
    this.assertPathSegment(snapshotId, 'snapshotId', 'volumev3', 'getSnapshot');
    const { url } = await this.serviceUrl(
      'volumev3',
      `/snapshots/${encodeURIComponent(snapshotId)}`,
      undefined,
      regionId,
    );
    try {
      const data = await this.authedJsonRequest<{ snapshot?: unknown }>({
        method: 'GET',
        url,
        service: 'volumev3',
        operation: 'getSnapshot',
      });
      const snap = asRecord(data?.snapshot);
      return snap ? parseSnapshot(snap) : null;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return null;
      throw error;
    }
  }

  async deleteSnapshot(snapshotId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    this.assertPathSegment(snapshotId, 'snapshotId', 'volumev3', 'deleteSnapshot');
    const { url } = await this.serviceUrl(
      'volumev3',
      `/snapshots/${encodeURIComponent(snapshotId)}`,
      undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'volumev3', 'deleteSnapshot', options.ignoreNotFound);
  }

  async deleteVolume(
    volumeId: string,
    options: OpenStackDeleteOptions & { cascade?: boolean } = {},
  ): Promise<void> {
    this.assertPathSegment(volumeId, 'volumeId', 'volumev3', 'deleteVolume');
    const { url } = await this.serviceUrl(
      'volumev3',
      `/volumes/${encodeURIComponent(volumeId)}`,
      options.cascade ? { cascade: 'true' } : undefined,
      options.regionId,
    );
    await this.deleteResource(url, 'volumev3', 'deleteVolume', options.ignoreNotFound);
  }

  // ==================== Internals ====================

  private async performKeystoneAuth(): Promise<OpenStackAuthSession> {
    const authPayload =
      this.config.authType === 'application_credential'
        ? {
            auth: {
              identity: {
                methods: ['application_credential'],
                application_credential: {
                  id: this.config.accessKeyId.trim(),
                  secret: this.config.accessKeySecret,
                },
              },
            },
          }
        : {
            auth: {
              identity: {
                methods: ['password'],
                password: {
                  user: {
                    name: this.config.accessKeyId.trim(),
                    domain: { name: this.config.userDomainName?.trim() || 'Default' },
                    password: this.config.accessKeySecret,
                  },
                },
              },
              scope: {
                project: this.config.projectId?.trim()
                  ? { id: this.config.projectId.trim() }
                  : {
                      name: this.config.projectName!.trim(),
                      domain: {
                        name:
                          this.config.projectDomainName?.trim() ||
                          this.config.userDomainName?.trim() ||
                          'Default',
                      },
                    },
              },
            },
          };

    const response = await this.executeRequest({
      method: 'POST',
      url: `${this.keystoneBaseUrl}/auth/tokens`,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(authPayload),
      service: 'identity',
      operation: 'authenticate',
      retryable: false,
    });

    const token = response.headers.get('x-subject-token')?.trim();
    if (!token) {
      throw new OpenStackRequestError({
        status: response.status,
        code: 'MISSING_SUBJECT_TOKEN',
        message: 'Keystone v3 auth response missing X-Subject-Token header',
        service: 'identity',
        operation: 'authenticate',
        requestId: readSafeRequestId(response.headers, this.secrets),
        retryable: false,
      });
    }

    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await response.json());
    } catch {
      body = null;
    }
    const tokenObj = asRecord(body?.token);
    const projectObj = asRecord(tokenObj?.project);
    const userObj = asRecord(tokenObj?.user);
    const expiresAtRaw = readString(tokenObj?.expires_at);
    const issuedAtRaw = readString(tokenObj?.issued_at);
    const projectId = readString(projectObj?.id);

    if (!expiresAtRaw || !projectId) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'INVALID_TOKEN_PAYLOAD',
        message: 'Keystone v3 token payload missing expires_at or scoped project.id',
        service: 'identity',
        operation: 'authenticate',
        requestId: readSafeRequestId(response.headers, this.secrets),
        retryable: false,
      });
    }

    if (this.config.projectId?.trim() && this.config.projectId.trim() !== projectId) {
      throw new OpenStackRequestError({
        status: 403,
        code: 'PROJECT_SCOPE_MISMATCH',
        message: 'Authenticated Keystone project does not match configured projectId',
        service: 'identity',
        operation: 'authenticate',
        requestId: readSafeRequestId(response.headers, this.secrets),
        retryable: false,
      });
    }

    const expiresAt = new Date(expiresAtRaw);
    if (!Number.isFinite(expiresAt.getTime())) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'INVALID_TOKEN_EXPIRY',
        message: 'Keystone v3 token expires_at is not a valid timestamp',
        service: 'identity',
        operation: 'authenticate',
        retryable: false,
      });
    }

    const catalogRaw = Array.isArray(tokenObj?.catalog) ? tokenObj.catalog : [];
    const catalog: OpenStackCatalogService[] = catalogRaw
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry.type === 'string'))
      .map((entry) => ({
        id: readString(entry.id),
        type: String(entry.type),
        name: readString(entry.name),
        endpoints: (Array.isArray(entry.endpoints) ? entry.endpoints : [])
          .map((ep) => asRecord(ep))
          .filter((ep): ep is Record<string, unknown> => Boolean(ep && typeof ep.url === 'string'))
          .map((ep): OpenStackCatalogEndpoint => ({
            id: readString(ep.id),
            interface: String(ep.interface ?? 'public'),
            region: typeof ep.region === 'string' ? ep.region : null,
            region_id: typeof ep.region_id === 'string' ? ep.region_id : null,
            url: String(ep.url),
          })),
      }));

    const dateHeader = response.headers.get('date');
    let clockSkewSeconds: number | undefined;
    let clockSkewWarning: string | undefined;
    if (dateHeader) {
      const remoteMs = Date.parse(dateHeader);
      if (Number.isFinite(remoteMs)) {
        clockSkewSeconds = Math.round((remoteMs - Date.now()) / 1000);
        if (Math.abs(clockSkewSeconds) > 30) {
          clockSkewWarning = `检测到平台主机与 OpenStack 控制面时钟偏差 ${clockSkewSeconds} 秒（阈值 ±30 秒），可能导致 Keystone Token 过期异常或签名失败，请尽快配置 NTP/Chrony 时间同步。`;
        }
      }
    }

    const catalogRegions = this.extractCatalogRegions(catalog);
    const session: OpenStackAuthSession = {
      token,
      expiresAt,
      ...(issuedAtRaw && Number.isFinite(new Date(issuedAtRaw).getTime())
        ? { issuedAt: new Date(issuedAtRaw) }
        : {}),
      projectId,
      projectName: readString(projectObj?.name),
      userId: readString(userObj?.id),
      userName: readString(userObj?.name),
      catalog,
      resolvedRegion: this.config.regionId || catalogRegions[0],
      ...(clockSkewSeconds !== undefined ? { clockSkewSeconds } : {}),
      ...(clockSkewWarning ? { clockSkewWarning } : {}),
    };

    storeCachedToken(this.cacheKey, session);
    return session;
  }

  private extractCatalogRegions(catalog: readonly OpenStackCatalogService[]): string[] {
    const regions = new Set<string>();
    for (const service of catalog) {
      for (const ep of service.endpoints) {
        const region = (ep.region_id ?? ep.region)?.trim();
        if (region) regions.add(region);
      }
    }
    return [...regions];
  }

  private validateCatalogEndpointUrl(rawUrl: string): URL | null {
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

  private tryResolveEndpoint(
    session: OpenStackAuthSession,
    serviceType: OpenStackServiceType,
    regionId?: string,
  ): string | null {
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const overrideUrl = this.config.endpointOverrides?.[serviceType]?.trim();
    if (overrideUrl) {
      const parsed = this.validateCatalogEndpointUrl(overrideUrl);
      if (!parsed) {
        throw new OpenStackRequestError({
          status: 400,
          code: 'INVALID_ENDPOINT_OVERRIDE',
          message: `OpenStack endpointOverrides.${serviceType} is invalid or targets a blocked metadata host`,
          service: serviceType,
          operation: 'resolveEndpoint',
          retryable: false,
        });
      }
      if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
        throw new OpenStackRequestError({
          status: 502,
          code: 'INSECURE_ENDPOINT_DOWNGRADE',
          message: `Refusing to downgrade HTTPS OpenStack session to plaintext HTTP endpoint override for service '${serviceType}'`,
          service: serviceType,
          operation: 'resolveEndpoint',
          retryable: false,
        });
      }
      return overrideUrl.replace(/\/+$/, '');
    }

    const aliases = SERVICE_TYPE_ALIASES[serviceType];
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const interfaceOrder: readonly string[] = explicitInternal
      ? ['internal', 'public']
      : ['public', 'internal'];

    let sawInsecureFallback = false;

    for (const alias of aliases) {
      const matchingServices = session.catalog.filter((svc) => svc.type === alias);
      if (matchingServices.length === 0) continue;

      const endpoints = matchingServices.flatMap((svc) => svc.endpoints);
      const regionMatched = targetRegion
        ? endpoints.filter((ep) => (ep.region_id ?? ep.region) === targetRegion)
        : endpoints;

      for (const iface of interfaceOrder) {
        const candidates = regionMatched.filter((ep) => ep.interface === iface && ep.url.trim());
        for (const candidate of candidates) {
          const parsed = this.validateCatalogEndpointUrl(candidate.url);
          if (!parsed) continue;
          // Prevent silent HTTPS -> HTTP downgrade when authUrl is HTTPS and internal interface was not explicitly opted into.
          if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
            sawInsecureFallback = true;
            continue;
          }
          return candidate.url.trim().replace(/\/+$/, '');
        }
      }
    }

    if (sawInsecureFallback) {
      throw new OpenStackRequestError({
        status: 502,
        code: 'INSECURE_ENDPOINT_DOWNGRADE',
        message: `Refusing to downgrade HTTPS OpenStack session to plaintext HTTP endpoint for service '${serviceType}'`,
        service: serviceType,
        operation: 'resolveEndpoint',
        retryable: false,
      });
    }
    return null;
  }

  private async listPaginatedCollection<T>(input: {
    service: OpenStackServiceType;
    operation: string;
    baseUrl: string;
    initialUrl: string;
    itemsKey: string;
    linksKey: string;
    parse: (raw: Record<string, unknown>) => T;
  }): Promise<T[]> {
    let nextUrl: string | null = input.initialUrl;
    const seenIds = new Set<string>();
    const visitedUrls = new Set<string>();
    const results: T[] = [];

    for (let page = 0; page < MAX_PAGINATION_PAGES && nextUrl; page += 1) {
      const currentUrl: string = nextUrl;
      if (visitedUrls.has(currentUrl)) break;
      visitedUrls.add(currentUrl);
      const data = await this.authedJsonRequest<Record<string, unknown>>({
        method: 'GET',
        url: currentUrl,
        service: input.service,
        operation: input.operation,
      });
      const rows = Array.isArray(data?.[input.itemsKey]) ? (data[input.itemsKey] as unknown[]) : [];
      for (const rawItem of rows) {
        const item = asRecord(rawItem);
        if (!item) continue;
        const itemId = typeof item.id === 'string' && item.id ? item.id : null;
        if (itemId && seenIds.has(itemId)) continue;
        if (itemId) seenIds.add(itemId);
        results.push(input.parse(item));
      }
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
      nextUrl =
        link?.href && link.href !== currentUrl
          ? this.resolveNextLink(input.baseUrl, link.href, input.service, input.operation)
          : null;
    }

    return results;
  }

  private async serviceUrl(
    serviceType: OpenStackServiceType,
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    regionId?: string,
  ): Promise<{ url: string; base: string; session: OpenStackAuthSession }> {
    const session = await this.authenticate();
    const base = this.resolveEndpoint(session, serviceType, regionId);
    return { url: appendQuery(base, path, query), base, session };
  }

  private async neutronUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    regionId?: string,
  ): Promise<{ url: string; base: string; session: OpenStackAuthSession }> {
    const session = await this.authenticate();
    const base = ensureVersionedBaseUrl(this.resolveEndpoint(session, 'network', regionId), 'v2.0');
    return { url: appendQuery(base, path, query), base, session };
  }

  private async glanceUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    regionId?: string,
  ): Promise<{ url: string; session: OpenStackAuthSession }> {
    const session = await this.authenticate();
    const base = ensureVersionedBaseUrl(this.resolveEndpoint(session, 'image', regionId), 'v2');
    return { url: appendQuery(base, path, query), session };
  }

  private resolveNextLink(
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

  private assertPathSegment(value: string, field: string, service: string, operation: string): void {
    if (typeof value !== 'string' || !value.trim() || /[/\\?#\s]/.test(value)) {
      throw new OpenStackRequestError({
        status: 400,
        code: 'INVALID_IDENTIFIER',
        message: `Invalid OpenStack ${field}`,
        service,
        operation,
        retryable: false,
      });
    }
  }

  private async deleteResource(
    url: string,
    service: string,
    operation: string,
    ignoreNotFound = false,
  ): Promise<void> {
    try {
      const response = await this.authedRequest({
        method: 'DELETE',
        url,
        service,
        operation,
      });
      void response.body?.cancel();
    } catch (error) {
      if (ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  private async authedJsonRequest<T>(input: {
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    url: string;
    headers?: Record<string, string>;
    body?: string;
    service: string;
    operation: string;
    timeoutMs?: number;
  }): Promise<T> {
    const response = await this.authedRequest({
      ...input,
      headers: { Accept: 'application/json', ...(input.headers ?? {}) },
    });
    if (response.status === 204) {
      void response.body?.cancel();
      return {} as T;
    }
    const text = await response.text();
    if (!text.trim()) {
      return {} as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new OpenStackRequestError({
        status: response.status,
        code: 'INVALID_JSON_RESPONSE',
        message: `OpenStack ${input.service}:${input.operation} returned malformed JSON`,
        service: input.service,
        operation: input.operation,
        requestId: readSafeRequestId(response.headers, this.secrets),
        retryable: false,
      });
    }
  }

  private async authedRequest(input: {
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    url: string;
    headers?: Record<string, string>;
    body?: string | OpenStackUploadStreamData;
    service: string;
    operation: string;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    allow401Retry?: boolean;
    extraSecrets?: readonly string[];
  }): Promise<Response> {
    const isIdempotentRead = input.method === 'GET' || input.method === 'HEAD';
    const allow401Retry = input.allow401Retry ?? true;
    let usedToken: string | null = null;

    const runWithToken = async (forceRefresh: boolean): Promise<Response> => {
      const session = await this.authenticate({ forceRefresh });
      usedToken = session.token;
      return this.executeRequest({
        method: input.method,
        url: input.url,
        headers: {
          ...(input.headers ?? {}),
          'X-Auth-Token': session.token,
        },
        body: input.body,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
        retryable: isIdempotentRead,
        service: input.service,
        operation: input.operation,
        extraSecrets: [session.token, ...(input.extraSecrets ?? [])],
      });
    };

    try {
      return await runWithToken(false);
    } catch (error) {
      if (
        allow401Retry &&
        usedToken !== null &&
        error instanceof OpenStackRequestError &&
        error.status === 401 &&
        error.operation !== 'authenticate'
      ) {
        const cached = tokenCache.get(this.cacheKey);
        if (cached && cached.session.token === usedToken) {
          tokenCache.delete(this.cacheKey);
        }
        return runWithToken(false);
      }
      throw error;
    }
  }

  private async executeRequest(options: LowLevelRequestOptions): Promise<Response> {
    const activeSecrets = options.extraSecrets?.length
      ? [...this.secrets, ...options.extraSecrets]
      : this.secrets;

    const runOnce = async (): Promise<Response> => {
      const timeoutMs = options.timeoutMs ?? this.timeoutMs;
      let response: Response;
      try {
        response = await this.dispatchHttp(options, timeoutMs);
      } catch (error) {
        const aborted = Boolean(options.abortSignal?.aborted);
        throw new OpenStackRequestError({
          status: 0,
          code: aborted ? 'REQUEST_ABORTED' : 'NETWORK_OR_TIMEOUT',
          message: `OpenStack ${options.service}:${options.operation} ${aborted ? 'aborted' : 'network or timeout error'}: ${sanitizeErrorSnippet(error instanceof Error ? error.message : String(error), activeSecrets)}`,
          service: options.service,
          operation: options.operation,
          retryable: !aborted,
        });
      }

      if (!response.ok) {
        const requestId = readSafeRequestId(response.headers, activeSecrets);
        const bodyText = await response.text().catch(() => '');
        const detail = this.extractErrorDetail(bodyText);
        const rawCode = detail.code?.trim();
        const safeCode =
          rawCode &&
          SAFE_ERROR_CODE_PATTERN.test(rawCode) &&
          !activeSecrets.some((secret) => secret && secret.length >= 4 && rawCode.includes(secret))
            ? rawCode
            : `HTTP_${response.status}`;
        const snippet = detail.message ? `: ${sanitizeErrorSnippet(detail.message, activeSecrets)}` : '';
        throw new OpenStackRequestError({
          status: response.status,
          code: safeCode,
          message: `OpenStack ${options.service}:${options.operation} failed (HTTP ${response.status} ${safeCode})${snippet}`,
          service: options.service,
          operation: options.operation,
          requestId,
          retryable: RETRYABLE_HTTP_STATUSES.has(response.status),
        });
      }

      return response;
    };

    if (!options.retryable || this.maxRetries <= 0) {
      return runOnce();
    }

    return retryReadOnlyCloudRequest(runOnce, {
      maxRetries: this.maxRetries,
      isRetryable: (error) => error instanceof OpenStackRequestError && error.retryable,
    });
  }

  private async dispatchHttp(options: LowLevelRequestOptions, timeoutMs: number): Promise<Response> {
    const headers = options.headers ?? {};
    const useCustomTls =
      !this.config.fetchImpl &&
      options.url.startsWith('https://') &&
      (this.config.insecure === true || Boolean(this.config.caCert));

    if (useCustomTls) {
      return nodeTlsRequest({
        url: options.url,
        method: options.method,
        headers,
        body: options.body,
        timeoutMs,
        abortSignal: options.abortSignal,
        insecure: this.config.insecure === true,
        caCert: this.config.caCert,
      });
    }

    const fetchFn = this.config.fetchImpl ?? globalThis.fetch;
    let body: BodyInit | undefined;
    let needsDuplex = false;

    if (options.body !== undefined) {
      if (typeof options.body === 'string') {
        body = options.body;
      } else if (options.body instanceof Uint8Array || Buffer.isBuffer(options.body)) {
        body = Buffer.from(options.body);
      } else if (isReadableStream(options.body)) {
        body = options.body as unknown as BodyInit;
        needsDuplex = true;
      } else if (isAsyncIterable(options.body)) {
        body = toWebReadableStream(options.body) as unknown as BodyInit;
        needsDuplex = true;
      }
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, timeoutSignal])
      : timeoutSignal;

    const init: RequestInit & { duplex?: 'half' } = {
      method: options.method,
      headers,
      body,
      redirect: 'error',
      signal,
      ...(needsDuplex ? { duplex: 'half' } : {}),
    };

    return fetchFn(options.url, init);
  }

  private extractErrorDetail(bodyText: string): { code?: string; message?: string } {
    if (!bodyText.trim()) return {};
    try {
      const parsed = asRecord(JSON.parse(bodyText));
      if (!parsed) return { message: bodyText };
      // Keystone: { error: { code, title, message } }
      const keystoneError = asRecord(parsed.error);
      if (keystoneError) {
        return {
          code: readString(keystoneError.title)?.replace(/\s+/g, '_').toUpperCase(),
          message: readString(keystoneError.message),
        };
      }
      // Neutron: { NeutronError: { type, message } }
      const neutronError = asRecord(parsed.NeutronError);
      if (neutronError) {
        return {
          code: readString(neutronError.type),
          message: readString(neutronError.message),
        };
      }
      // Nova / Cinder: { badRequest: { message }, itemNotFound: { message }, ... }
      for (const [key, value] of Object.entries(parsed)) {
        const nested = asRecord(value);
        if (nested && typeof nested.message === 'string') {
          return { code: key, message: nested.message };
        }
      }
      if (typeof parsed.message === 'string') {
        return { message: parsed.message };
      }
    } catch {
      return { message: bodyText };
    }
    return {};
  }
}

export function encodeNovaUserDataBase64(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length > 0 &&
    !/\s/.test(trimmed) &&
    trimmed.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) &&
    Buffer.from(trimmed, 'base64').toString('base64') === trimmed
  ) {
    return trimmed;
  }
  return Buffer.from(value, 'utf8').toString('base64');
}
