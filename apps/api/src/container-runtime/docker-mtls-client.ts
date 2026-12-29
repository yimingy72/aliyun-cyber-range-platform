import * as http from 'node:http';
import * as https from 'node:https';
import type { Duplex } from 'node:stream';
import { PassThrough } from 'node:stream';

import type {
  DockerCommitResult, DockerContainerCreateOptions, DockerContainerInspectResult,
  DockerContainerSummary, DockerExecCreateOptions, DockerExecInspectResult, DockerExecStreamHandle,
  DockerIpvlanNetworkCreateSpec, DockerIsolatedBridgeNetworkSpec, DockerMtlsCredentials,
  DockerNetworkInspectResult, DockerPushResult, DockerRegistryAuth,
  OpenStackContainerNodeSpec, OpenStackContainerPortExposure,
} from './container-runtime.types';
import {
  extractImageRegistryHost, extractRegistryHostPort, normalizeRegistryHostForMatch,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';

const DEFAULT_DOCKER_API_VERSION = 'v1.45';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_IMAGE_OPERATION_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_IDEMPOTENT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_MEMORY_LIMIT_MB = 512;
const DEFAULT_CPU_LIMIT = 1;
const DEFAULT_PID_LIMIT = 256;
const MAX_STORAGE_QUOTA_GB = 500;
const MAX_DEMUX_FRAME_BYTES = 16 * 1024 * 1024;
const TRANSIENT_DOCKER_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN']);

export const DEFAULT_DOCKER_MTU = 1450;
export const DEFAULT_SHARED_SINGLE_STORAGE_QUOTA_GB = 10;
export const DEFAULT_DEDICATED_STORAGE_QUOTA_GB = 20;

// P2: Expanded dangerous capabilities rejected when privileged mode is false.
const DANGEROUS_CAPABILITIES = new Set([
  'ALL', 'BPF', 'DAC_READ_SEARCH', 'MAC_ADMIN', 'MAC_OVERRIDE', 'NET_ADMIN',
  'PERFMON', 'SYS_ADMIN', 'SYS_BOOT', 'SYS_MODULE', 'SYS_PTRACE', 'SYS_RAWIO',
]);

// Redline #5: Strict minimal capability allowlist permitted on shared_single multi-tenant hosts.
export const SHARED_SINGLE_ALLOWED_CAPABILITIES = new Set([
  'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'SETGID', 'SETUID', 'SETPCAP', 'NET_BIND_SERVICE',
]);

function resolvePositiveTimeoutMs(
  override: number | undefined,
  envKey: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.trunc(override);
  const parsed = Number.parseInt(env[envKey] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveDockerApiTimeoutMs(override?: number, env: NodeJS.ProcessEnv = process.env): number {
  return resolvePositiveTimeoutMs(override, 'OPENSTACK_DOCKER_API_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, env);
}

export function resolveDockerImageTimeoutMs(override?: number, env: NodeJS.ProcessEnv = process.env): number {
  return resolvePositiveTimeoutMs(override, 'OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS', DEFAULT_IMAGE_OPERATION_TIMEOUT_MS, env);
}

export interface SharedHostCompatibilityResult {
  allowed: boolean;
  reasons: string[];
}

export function evaluateSharedHostCompatibility(
  spec: Pick<
    OpenStackContainerNodeSpec,
    'privileged' | 'hostNetwork' | 'hostPid' | 'hostIpc' | 'bindMounts' | 'devices' | 'capabilitiesAdd'
  >,
): SharedHostCompatibilityResult {
  const reasons: string[] = [];
  if (spec.privileged) reasons.push('privileged=true is forbidden on shared_single hosts');
  if (spec.hostNetwork) reasons.push('hostNetwork=true is forbidden on shared_single hosts');
  if (spec.hostPid) reasons.push('hostPid=true is forbidden on shared_single hosts');
  if (spec.hostIpc) reasons.push('hostIpc=true is forbidden on shared_single hosts');
  if (spec.bindMounts?.length) reasons.push('host bindMounts are forbidden on shared_single hosts');
  if (spec.devices?.length) reasons.push('host device passthrough is forbidden on shared_single hosts');

  for (const cap of spec.capabilitiesAdd ?? []) {
    const normalized = cap.trim().toUpperCase().replace(/^CAP_/, '');
    if (!SHARED_SINGLE_ALLOWED_CAPABILITIES.has(normalized)) {
      reasons.push(`capability "${cap}" is outside the shared_single minimal allowlist`);
    }
  }
  return { allowed: reasons.length === 0, reasons };
}

export function sanitizeDockerErrorMessage(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_PEM]')
    .replace(
      /("?(?:password|passwd|secret|token|privateKey|clientKeyPem|X-Registry-Auth)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\b([A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|PRIVATE_KEY|API_KEY)[A-Z0-9_]*)=([^\s,"']+)/g, '$1=[REDACTED]');
}

export class DockerMtlsError extends Error {
  readonly statusCode?: number;
  readonly method: string;
  readonly path: string;
  readonly code?: string;
  readonly beforeResponse?: boolean;

  constructor(options: {
    message: string;
    method: string;
    path: string;
    statusCode?: number;
    code?: string;
    beforeResponse?: boolean;
  }) {
    super(sanitizeDockerErrorMessage(options.message));
    this.name = 'DockerMtlsError';
    this.statusCode = options.statusCode;
    this.method = options.method;
    this.path = options.path;
    this.code = options.code;
    this.beforeResponse = options.beforeResponse;
  }
}

export interface DockerMtlsClientLike {
  ping(): Promise<boolean>;
  pullImage(image: string, registryAuth?: DockerRegistryAuth): Promise<{ image: string; statusLines: string[] }>;
  createContainer(options: DockerContainerCreateOptions): Promise<{ id: string; warnings: string[] }>;
  startContainer(containerId: string): Promise<void>;
  stopContainer(containerId: string, timeoutSec?: number): Promise<void>;
  restartContainer(containerId: string, timeoutSec?: number): Promise<void>;
  removeContainer(containerId: string, options?: { force?: boolean; removeVolumes?: boolean }): Promise<void>;
  inspectContainer(containerId: string): Promise<DockerContainerInspectResult>;
  listContainers(options?: { all?: boolean; labelFilters?: Record<string, string> }): Promise<DockerContainerSummary[]>;
  commitContainer(options: {
    containerId: string;
    repo: string;
    tag: string;
    comment?: string;
    author?: string;
    pause?: boolean;
  }): Promise<DockerCommitResult>;
  pushImage(options: { repo: string; tag: string; registryAuth?: DockerRegistryAuth }): Promise<DockerPushResult>;
  createIpvlanNetwork(spec: DockerIpvlanNetworkCreateSpec): Promise<{ id: string; warning?: string }>;
  createIsolatedBridgeNetwork(spec: DockerIsolatedBridgeNetworkSpec): Promise<{ id: string; warning?: string }>;
  inspectNetwork(networkIdOrName: string): Promise<DockerNetworkInspectResult>;
  removeNetwork(networkIdOrName: string): Promise<void>;
  createExec(containerId: string, options?: DockerExecCreateOptions): Promise<{ id: string }>;
  startExecStream(execId: string, options?: { tty?: boolean }): Promise<DockerExecStreamHandle>;
  resizeExec(execId: string, cols: number, rows: number): Promise<void>;
  inspectExec(execId: string): Promise<DockerExecInspectResult>;
  runHostMaintenanceCommand?(options: {
    image: string;
    command: string[];
    registryAuth?: DockerRegistryAuth;
    timeoutMs?: number;
  }): Promise<{ exitCode: number; output: string }>;
  pruneImages?(options?: {
    all?: boolean;
    until?: string;
    preserveImages?: string[];
  }): Promise<{ imagesDeleted: number; spaceReclaimedBytes: number }>;
  getHostDiskUsagePercent?(options?: {
    helperImage?: string;
    registryAuth?: DockerRegistryAuth;
  }): Promise<number | null>;
  close(): void;
}

function validateMtu(mtu: number | undefined): number {
  const resolved = mtu ?? DEFAULT_DOCKER_MTU;
  if (!Number.isInteger(resolved) || resolved < 1280 || resolved > 9000) {
    throw new Error(`Docker network MTU must be an integer between 1280 and 9000 (got ${resolved}).`);
  }
  return resolved;
}

function parseImageReference(image: string): { fromImage: string; tag: string } {
  const trimmed = image.trim();
  if (!trimmed) throw new Error('Container image reference must not be empty.');
  const digestIdx = trimmed.indexOf('@');
  if (digestIdx !== -1) return { fromImage: trimmed.slice(0, digestIdx), tag: trimmed.slice(digestIdx + 1) };
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > trimmed.lastIndexOf('/')) {
    return { fromImage: trimmed.slice(0, lastColon), tag: trimmed.slice(lastColon + 1) };
  }
  return { fromImage: trimmed, tag: 'latest' };
}

function encodeRegistryAuthHeader(auth: DockerRegistryAuth): string {
  return Buffer.from(
    JSON.stringify({
      username: auth.username,
      password: auth.password,
      serveraddress: auth.serveraddress,
      ...(auth.email ? { email: auth.email } : {}),
    }),
    'utf8',
  ).toString('base64');
}

function parseNdjsonStream(raw: string, method: string, requestPath: string): { statusLines: string[]; digest?: string } {
  const statusLines: string[] = [];
  let digest: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      statusLines.push(trimmed);
      continue;
    }

    const errorMessage =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof (parsed.errorDetail as { message?: unknown } | undefined)?.message === 'string'
          ? String((parsed.errorDetail as { message: string }).message)
          : undefined;
    if (errorMessage) {
      throw new DockerMtlsError({
        message: `Docker stream operation failed: ${errorMessage}`,
        method,
        path: requestPath,
        code: 'DOCKER_STREAM_ERROR',
      });
    }
    if (typeof parsed.status === 'string') statusLines.push(parsed.status);
    const auxDigest = (parsed.aux as { Digest?: unknown } | undefined)?.Digest;
    if (typeof auxDigest === 'string' && auxDigest.length > 0) digest = auxDigest;
  }
  return { statusLines, digest };
}

/** Validates Docker 8-byte multiplexed stream headers and bounds frame size to prevent OOM. */
export function demuxDockerStreamChunk(
  buffer: Buffer,
  maxFrameBytes = MAX_DEMUX_FRAME_BYTES,
): { frames: Buffer[]; remainder: Buffer } {
  const frames: Buffer[] = [];
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    if (buffer[offset] > 2 || buffer[offset + 1] !== 0 || buffer[offset + 2] !== 0 || buffer[offset + 3] !== 0) {
      throw new Error(`Invalid Docker multiplexed stream frame header at offset ${offset}.`);
    }
    const payloadSize = buffer.readUInt32BE(offset + 4);
    if (payloadSize > maxFrameBytes) {
      throw new Error(`Docker stream frame size ${payloadSize} exceeds maximum ${maxFrameBytes} bytes.`);
    }
    if (offset + 8 + payloadSize > buffer.length) break;
    frames.push(buffer.subarray(offset + 8, offset + 8 + payloadSize));
    offset += 8 + payloadSize;
  }
  return { frames, remainder: buffer.subarray(offset) };
}

function emitDeferredStreamError(stream: PassThrough, err: DockerMtlsError): void {
  setImmediate(() => {
    if (stream.listenerCount('error') > 0) stream.emit('error', err);
    else if (!stream.destroyed) stream.destroy();
  });
}

function buildIpamConfig(subnetCidr: string, gatewayIp?: string) {
  return {
    Driver: 'default',
    Config: [{ Subnet: subnetCidr, ...(gatewayIp ? { Gateway: gatewayIp } : {}) }],
  };
}

type RawRequestOptions = {
  body?: unknown;
  headers?: Record<string, string>;
  allowedStatusCodes?: number[];
  skipApiPrefix?: boolean;
  timeoutMs?: number;
  retryPreResponseConnect?: boolean;
};

export class DockerMtlsClient implements DockerMtlsClientLike {
  private readonly endpointUrl: URL;
  private readonly apiVersion: string;
  private readonly timeoutMs: number;
  private readonly imageOperationTimeoutMs: number;
  private readonly agent: https.Agent;
  private readonly caCertPem: string;
  private readonly clientCertPem: string;
  private readonly clientKeyPem: string;
  private readonly serverName?: string;
  private readonly privateRegistryPullHost?: string;
  private readonly maxIdempotentRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly requestImpl: NonNullable<DockerMtlsCredentials['requestImpl']>;

  constructor(credentials: DockerMtlsCredentials) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(credentials.endpoint);
    } catch {
      throw new Error('Docker mTLS endpoint must be a valid https:// URL.');
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Docker API endpoint must use https:// with mTLS; plaintext HTTP/TCP is forbidden.');
    }
    if ((parsedUrl.port ? Number(parsedUrl.port) : 443) === 2375) {
      throw new Error('Docker API plaintext port 2375 is forbidden; use mTLS port (e.g. 2376).');
    }
    if (!credentials.caCertPem?.includes('BEGIN CERTIFICATE')) {
      throw new Error('Docker mTLS client requires a valid PEM caCertPem.');
    }
    if (!credentials.clientCertPem?.includes('BEGIN CERTIFICATE')) {
      throw new Error('Docker mTLS client requires a valid PEM clientCertPem.');
    }
    if (!credentials.clientKeyPem?.includes('PRIVATE KEY')) {
      throw new Error('Docker mTLS client requires a valid PEM clientKeyPem.');
    }

    this.endpointUrl = parsedUrl;
    this.apiVersion = (credentials.apiVersion ?? DEFAULT_DOCKER_API_VERSION).replace(/^\/+|\/+$/g, '');
    this.timeoutMs = resolveDockerApiTimeoutMs(credentials.timeoutMs);
    this.imageOperationTimeoutMs = resolveDockerImageTimeoutMs(credentials.imageOperationTimeoutMs);
    this.caCertPem = credentials.caCertPem;
    this.clientCertPem = credentials.clientCertPem;
    this.clientKeyPem = credentials.clientKeyPem;
    this.serverName = credentials.serverName;
    this.privateRegistryPullHost = credentials.privateRegistryPullHost;
    this.maxIdempotentRetries =
      typeof credentials.maxIdempotentRetries === 'number' && credentials.maxIdempotentRetries >= 0
        ? Math.min(3, Math.trunc(credentials.maxIdempotentRetries))
        : DEFAULT_MAX_IDEMPOTENT_RETRIES;
    this.retryBaseDelayMs =
      typeof credentials.retryBaseDelayMs === 'number' && credentials.retryBaseDelayMs >= 0
        ? Math.trunc(credentials.retryBaseDelayMs)
        : DEFAULT_RETRY_BASE_DELAY_MS;
    this.requestImpl = credentials.requestImpl ?? https.request;

    this.agent = new https.Agent({
      ca: this.caCertPem,
      cert: this.clientCertPem,
      key: this.clientKeyPem,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      keepAlive: true,
      servername: this.serverName,
    });
  }

  close(): void {
    this.agent.destroy();
  }

  async ping(): Promise<boolean> {
    const res = await this.requestRaw('GET', '/_ping', { skipApiPrefix: true });
    return res.statusCode === 200 && res.body.trim() === 'OK';
  }

  private normalizeImageRef(imageOrRepo: string): string {
    return rewritePrivateRegistryImageRef(imageOrRepo, { pullHost: this.privateRegistryPullHost });
  }

  private resolveMatchingRegistryAuth(
    resolvedImageOrRepo: string,
    registryAuth?: DockerRegistryAuth,
  ): DockerRegistryAuth | undefined {
    if (!registryAuth) return undefined;
    const imageHost = normalizeRegistryHostForMatch(extractImageRegistryHost(resolvedImageOrRepo));
    const authHostRaw = extractRegistryHostPort(registryAuth.serveraddress)?.toLowerCase() ?? null;
    const authHost = normalizeRegistryHostForMatch(authHostRaw);
    if (!imageHost || !authHost || imageHost !== authHost) return undefined;
    const configuredHost = normalizeRegistryHostForMatch(this.privateRegistryPullHost);
    if (configuredHost && imageHost !== configuredHost) return undefined;
    return { ...registryAuth, serveraddress: authHostRaw ?? authHost };
  }

  async pullImage(image: string, registryAuth?: DockerRegistryAuth): Promise<{ image: string; statusLines: string[] }> {
    const resolvedImage = this.normalizeImageRef(image);
    const { fromImage, tag } = parseImageReference(resolvedImage);
    const requestPath = `/images/create?${new URLSearchParams({ fromImage, tag })}`;
    const matchedAuth = this.resolveMatchingRegistryAuth(resolvedImage, registryAuth);
    const res = await this.requestRaw('POST', requestPath, {
      headers: matchedAuth ? { 'X-Registry-Auth': encodeRegistryAuthHeader(matchedAuth) } : undefined,
      timeoutMs: this.imageOperationTimeoutMs,
      retryPreResponseConnect: true,
    });
    return { image: resolvedImage, statusLines: parseNdjsonStream(res.body, 'POST', requestPath).statusLines };
  }

  async createContainer(options: DockerContainerCreateOptions): Promise<{ id: string; warnings: string[] }> {
    const hostPlacement = options.hostPlacement ?? 'dedicated_range';
    const isShared = hostPlacement === 'shared_single';
    const privileged = Boolean(options.privileged);
    const capabilitiesAdd = options.capabilitiesAdd ?? [];

    // Redline #5: Hard-reject high-risk container options on shared_single multi-tenant hosts.
    if (isShared) {
      const compatibility = evaluateSharedHostCompatibility(options);
      if (!compatibility.allowed) {
        throw new Error(`Security Redline #5 violation on shared_single host: ${compatibility.reasons.join('; ')}`);
      }
    } else if (!privileged) {
      const forbidden = capabilitiesAdd.find((cap) =>
        DANGEROUS_CAPABILITIES.has(cap.trim().toUpperCase().replace(/^CAP_/, '')),
      );
      if (forbidden) throw new Error(`Capability "${forbidden}" is rejected when privileged mode is disabled.`);
    }

    // Redline #10: Enforce XFS pquota --storage-opt size=<N>G disk quota on every container.
    const storageQuotaGb =
      options.storageQuotaGb ?? (isShared ? DEFAULT_SHARED_SINGLE_STORAGE_QUOTA_GB : DEFAULT_DEDICATED_STORAGE_QUOTA_GB);
    if (!Number.isInteger(storageQuotaGb) || storageQuotaGb < 1 || storageQuotaGb > MAX_STORAGE_QUOTA_GB) {
      throw new Error(`storageQuotaGb must be an integer between 1 and ${MAX_STORAGE_QUOTA_GB}.`);
    }

    const memoryBytes = Math.round((options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB) * 1024 * 1024);
    const exposedPorts: Record<string, Record<string, never>> = {};
    const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    const registerPort = (port: OpenStackContainerPortExposure, allowHostBinding: boolean) => {
      const key = `${port.containerPort}/${port.protocol ?? 'tcp'}`;
      exposedPorts[key] = {};
      if (allowHostBinding && port.hostPort !== undefined) {
        portBindings[key] = [{ HostIp: port.hostIp ?? '127.0.0.1', HostPort: String(port.hostPort) }];
      }
    };
    // P1-2: Strip caller-supplied hostPort/hostIp on shared_single; only scheduler platformAllocatedPorts bind host ports.
    for (const port of options.ports ?? []) registerPort(port, !isShared);
    for (const allocated of options.platformAllocatedPorts ?? []) registerPort(allocated, true);

    const binds = (options.bindMounts ?? []).map((m) => `${m.source}:${m.target}${m.readonly ? ':ro' : ''}`);
    const devices = (options.devices ?? []).map((d) => ({
      PathOnHost: d.hostPath,
      PathInContainer: d.containerPath,
      CgroupPermissions: d.permissions ?? 'rwm',
    }));
    const envList = Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const useHostNetwork = !isShared && Boolean(options.hostNetwork);

    const payload = {
      Image: this.normalizeImageRef(options.image),
      Cmd: options.command,
      Entrypoint: options.entrypoint,
      WorkingDir: options.workingDir,
      Env: envList.length > 0 ? envList : undefined,
      Labels: {
        ...(options.labels ?? {}),
        'cyber-range.managed': 'true',
        'cyber-range.instance-id': options.instanceId,
        'cyber-range.node-key': options.nodeKey,
        'cyber-range.owner-id': options.ownerId,
        'cyber-range.host-placement': hostPlacement,
        'cyber-range.storage-quota-gb': String(storageQuotaGb),
      },
      Tty: options.tty ?? true,
      OpenStdin: options.openStdin ?? true,
      ExposedPorts: Object.keys(exposedPorts).length > 0 ? exposedPorts : undefined,
      HostConfig: {
        Memory: memoryBytes,
        MemorySwap: memoryBytes, // Explicitly disable Docker's default 2x swap headroom.
        NanoCpus: Math.round((options.cpuLimit ?? DEFAULT_CPU_LIMIT) * 1_000_000_000),
        PidsLimit: options.pidLimit ?? DEFAULT_PID_LIMIT,
        Privileged: privileged,
        ReadonlyRootfs: Boolean(options.readonlyRootfs),
        StorageOpt: { size: `${storageQuotaGb}G` },
        CapDrop: isShared ? ['ALL'] : (options.capabilitiesDrop ?? (privileged ? undefined : ['ALL'])),
        CapAdd: capabilitiesAdd.length > 0 ? capabilitiesAdd : undefined,
        SecurityOpt: isShared || !privileged ? ['no-new-privileges:true'] : undefined,
        PidMode: !isShared && options.hostPid ? 'host' : undefined,
        IpcMode: !isShared && options.hostIpc ? 'host' : undefined,
        Binds: !isShared && binds.length > 0 ? binds : undefined,
        Devices: !isShared && devices.length > 0 ? devices : undefined,
        NetworkMode: useHostNetwork ? 'host' : options.networkName,
        PortBindings: Object.keys(portBindings).length > 0 ? portBindings : undefined,
      },
      NetworkingConfig: useHostNetwork
        ? undefined
        : { EndpointsConfig: { [options.networkName]: options.fixedIp ? { IPAMConfig: { IPv4Address: options.fixedIp } } : {} } },
    };

    const res = await this.requestJson<{ Id: string; Warnings?: string[] | null }>(
      'POST',
      `/containers/create?${new URLSearchParams({ name: options.name })}`,
      { body: payload },
    );
    return { id: res.Id, warnings: res.Warnings ?? [] };
  }

  async startContainer(containerId: string): Promise<void> {
    await this.requestRaw('POST', `/containers/${encodeURIComponent(containerId)}/start`, { allowedStatusCodes: [204, 304] });
  }

  async stopContainer(containerId: string, timeoutSec = 10): Promise<void> {
    await this.requestRaw('POST', `/containers/${encodeURIComponent(containerId)}/stop?t=${timeoutSec}`, {
      allowedStatusCodes: [204, 304],
    });
  }

  async restartContainer(containerId: string, timeoutSec = 10): Promise<void> {
    await this.requestRaw('POST', `/containers/${encodeURIComponent(containerId)}/restart?t=${timeoutSec}`, {
      allowedStatusCodes: [204],
    });
  }

  async removeContainer(containerId: string, options?: { force?: boolean; removeVolumes?: boolean }): Promise<void> {
    const query = new URLSearchParams({
      force: String(Boolean(options?.force)),
      v: String(Boolean(options?.removeVolumes ?? true)),
    });
    await this.requestRaw('DELETE', `/containers/${encodeURIComponent(containerId)}?${query}`, { allowedStatusCodes: [204] });
  }

  inspectContainer(containerId: string): Promise<DockerContainerInspectResult> {
    return this.requestJson<DockerContainerInspectResult>('GET', `/containers/${encodeURIComponent(containerId)}/json`);
  }

  listContainers(options?: { all?: boolean; labelFilters?: Record<string, string> }): Promise<DockerContainerSummary[]> {
    const params = new URLSearchParams({ all: String(Boolean(options?.all ?? true)) });
    if (options?.labelFilters && Object.keys(options.labelFilters).length > 0) {
      params.set('filters', JSON.stringify({ label: Object.entries(options.labelFilters).map(([k, v]) => `${k}=${v}`) }));
    }
    return this.requestJson<DockerContainerSummary[]>('GET', `/containers/json?${params}`);
  }

  async commitContainer(options: {
    containerId: string;
    repo: string;
    tag: string;
    comment?: string;
    author?: string;
    pause?: boolean;
  }): Promise<DockerCommitResult> {
    const resolvedRepo = this.normalizeImageRef(options.repo);
    const params = new URLSearchParams({
      container: options.containerId,
      repo: resolvedRepo,
      tag: options.tag,
      pause: String(options.pause ?? true),
    });
    if (options.comment) params.set('comment', options.comment);
    if (options.author) params.set('author', options.author);
    const res = await this.requestJson<{ Id: string }>('POST', `/commit?${params}`, {
      body: {},
      timeoutMs: this.imageOperationTimeoutMs,
    });
    return { id: res.Id, imageRef: `${resolvedRepo}:${options.tag}` };
  }

  async pushImage(options: { repo: string; tag: string; registryAuth?: DockerRegistryAuth }): Promise<DockerPushResult> {
    const resolvedRepo = this.normalizeImageRef(options.repo);
    const requestPath = `/images/${encodeURIComponent(resolvedRepo)}/push?${new URLSearchParams({ tag: options.tag })}`;
    const matchedAuth = this.resolveMatchingRegistryAuth(resolvedRepo, options.registryAuth);
    const res = await this.requestRaw('POST', requestPath, {
      headers: {
        'X-Registry-Auth': matchedAuth
          ? encodeRegistryAuthHeader(matchedAuth)
          : Buffer.from('{}', 'utf8').toString('base64'),
      },
      timeoutMs: this.imageOperationTimeoutMs,
    });
    const parsed = parseNdjsonStream(res.body, 'POST', requestPath);
    return { imageRef: `${resolvedRepo}:${options.tag}`, digest: parsed.digest, statusLines: parsed.statusLines };
  }

  async pruneImages(options?: { all?: boolean; until?: string; preserveImages?: string[] }): Promise<{ imagesDeleted: number; spaceReclaimedBytes: number }> {
    const rawUntil = options?.until?.trim() || process.env.OPENSTACK_CONTAINER_HOST_IMAGE_GC_MIN_AGE?.trim() || '1h';
    const filters: Record<string, string[]> = {
      ...(options?.all !== false ? { dangling: ['false'] } : {}),
      until: [/^\d+[smhd]$/.test(rawUntil) ? rawUntil : '1h'],
    };
    const query = `?${new URLSearchParams({ filters: JSON.stringify(filters) })}`;

    // Temporarily pin preserved images via unstarted containers so Docker's `until` prune never deletes them.
    const pinContainerIds: string[] = [];
    for (const rawImg of [...new Set((options?.preserveImages ?? []).map((img) => img.trim()).filter(Boolean))]) {
      const normalizedImg = this.normalizeImageRef(rawImg);
      try {
        await this.requestRaw('GET', `/images/${encodeURIComponent(normalizedImg)}/json`, { timeoutMs: 5_000 });
        const pinName = `cr-prune-pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const created = await this.requestJson<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(pinName)}`, {
          body: { Image: normalizedImg, Cmd: ['/bin/true'], Labels: { 'cyber-range.managed': 'true', 'cyber-range.role': 'image-prune-pin' } },
          timeoutMs: 10_000,
        });
        if (created?.Id) pinContainerIds.push(created.Id);
      } catch { /* best-effort pin */ }
    }

    try {
      const res = await this.requestJson<{ ImagesDeleted?: Array<{ Untagged?: string; Deleted?: string }> | null; SpaceReclaimed?: number }>(
        'POST', `/images/prune${query}`, { timeoutMs: this.imageOperationTimeoutMs },
      );
      return {
        imagesDeleted: Array.isArray(res.ImagesDeleted) ? res.ImagesDeleted.length : 0,
        spaceReclaimedBytes: typeof res.SpaceReclaimed === 'number' && Number.isFinite(res.SpaceReclaimed) ? res.SpaceReclaimed : 0,
      };
    } finally {
      for (const pinId of pinContainerIds) await this.removeContainer(pinId, { force: true, removeVolumes: true }).catch(() => undefined);
    }
  }

  async getHostDiskUsagePercent(options?: { helperImage?: string; registryAuth?: DockerRegistryAuth }): Promise<number | null> {
    const helperImage = options?.helperImage?.trim() || process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20';
    try {
      const res = await this.runHostMaintenanceCommand({
        image: helperImage,
        command: ["df -P /host/var/lib/docker 2>/dev/null | awk 'NR==2 {gsub(/%/,\"\",$5); print $5}'"],
        registryAuth: options?.registryAuth,
        timeoutMs: 15_000,
      });
      if (res.exitCode !== 0) return null;
      const line = res.output.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
      if (!/^\d{1,3}$/.test(line)) return null;
      const pct = Number.parseInt(line, 10);
      return pct >= 0 && pct <= 100 ? pct : null;
    } catch {
      return null;
    }
  }

  private async createDockerNetwork(input: {
    name: string;
    driver: 'ipvlan' | 'bridge';
    driverLabel: string;
    internal?: boolean;
    mtu?: number;
    options: Record<string, string>;
    subnetCidr?: string;
    gatewayIp?: string;
    labels?: Record<string, string>;
  }): Promise<{ id: string; warning?: string }> {
    const mtu = validateMtu(input.mtu);
    const res = await this.requestJson<{ Id: string; Warning?: string }>('POST', '/networks/create', {
      body: {
        Name: input.name,
        CheckDuplicate: true,
        Driver: input.driver,
        Internal: Boolean(input.internal),
        Attachable: false,
        Options: { ...input.options, 'com.docker.network.driver.mtu': String(mtu) },
        ...(input.subnetCidr ? { IPAM: buildIpamConfig(input.subnetCidr, input.gatewayIp) } : {}),
        Labels: {
          ...(input.labels ?? {}),
          'cyber-range.managed': 'true',
          'cyber-range.network-driver': input.driverLabel,
          'cyber-range.mtu': String(mtu),
        },
      },
    });
    return { id: res.Id, warning: res.Warning || undefined };
  }

  createIpvlanNetwork(spec: DockerIpvlanNetworkCreateSpec): Promise<{ id: string; warning?: string }> {
    return this.createDockerNetwork({
      name: spec.name,
      driver: 'ipvlan',
      driverLabel: 'ipvlan-l2',
      internal: spec.internal,
      mtu: spec.mtu,
      options: { parent: spec.parentInterface, ipvlan_mode: 'l2', ...(spec.ipvlanFlag ? { ipvlan_flag: spec.ipvlanFlag } : {}) },
      subnetCidr: spec.subnetCidr,
      gatewayIp: spec.gatewayIp,
      labels: spec.labels,
    });
  }

  createIsolatedBridgeNetwork(spec: DockerIsolatedBridgeNetworkSpec): Promise<{ id: string; warning?: string }> {
    return this.createDockerNetwork({
      name: spec.name,
      driver: 'bridge',
      driverLabel: 'isolated-bridge',
      internal: spec.internal,
      mtu: spec.mtu,
      options: {
        'com.docker.network.bridge.enable_icc': 'false',
        'com.docker.network.bridge.enable_ip_masquerade': spec.enableMasquerade === false ? 'false' : 'true',
      },
      subnetCidr: spec.subnetCidr,
      gatewayIp: spec.gatewayIp,
      labels: spec.labels,
    });
  }

  inspectNetwork(networkIdOrName: string): Promise<DockerNetworkInspectResult> {
    return this.requestJson<DockerNetworkInspectResult>('GET', `/networks/${encodeURIComponent(networkIdOrName)}`);
  }

  async removeNetwork(networkIdOrName: string): Promise<void> {
    await this.requestRaw('DELETE', `/networks/${encodeURIComponent(networkIdOrName)}`, { allowedStatusCodes: [204] });
  }

  async createExec(containerId: string, options?: DockerExecCreateOptions): Promise<{ id: string }> {
    if (options?.hostPlacement === 'shared_single' && options?.privileged) {
      throw new Error('P1-2 violation: privileged docker exec is forbidden on shared_single hosts.');
    }
    const envList = Object.entries(options?.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const sz = options?.consoleSize;
    const consoleSize =
      Array.isArray(sz) && sz.length === 2 && Number.isInteger(sz[0]) && sz[0] >= 4 && sz[0] <= 200 && Number.isInteger(sz[1]) && sz[1] >= 10 && sz[1] <= 500
        ? ([sz[0], sz[1]] as [number, number])
        : undefined;
    const res = await this.requestJson<{ Id: string }>('POST', `/containers/${encodeURIComponent(containerId)}/exec`, {
      body: {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: options?.tty ?? true,
        ConsoleSize: consoleSize,
        Privileged: options?.hostPlacement === 'shared_single' ? false : Boolean(options?.privileged),
        Cmd: options?.cmd?.length ? options.cmd : ['/bin/sh'],
        User: options?.user,
        WorkingDir: options?.workingDir,
        Env: envList.length > 0 ? envList : undefined,
      },
    });
    return { id: res.Id };
  }

  private buildHttpsOptions(method: string, path: string, headers: Record<string, string | number>, dedicatedTls = false): https.RequestOptions {
    const base: https.RequestOptions = {
      protocol: 'https:',
      hostname: this.endpointUrl.hostname,
      port: this.endpointUrl.port ? Number(this.endpointUrl.port) : 443,
      path,
      method,
      headers,
    };
    return dedicatedTls
      ? { ...base, agent: false, ca: this.caCertPem, cert: this.clientCertPem, key: this.clientKeyPem, rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: this.serverName }
      : { ...base, agent: this.agent };
  }

  private dockerError(
    method: string, path: string, message: string,
    opts?: { statusCode?: number; code?: string; beforeResponse?: boolean },
  ): DockerMtlsError {
    return new DockerMtlsError({ message, method, path, ...opts });
  }

  async startExecStream(execId: string, options?: { tty?: boolean }): Promise<DockerExecStreamHandle> {
    const tty = options?.tty ?? true;
    const requestPath = `/${this.apiVersion}/exec/${encodeURIComponent(execId)}/start`;
    const bodyString = JSON.stringify({ Detach: false, Tty: tty });

    return new Promise<DockerExecStreamHandle>((resolve, reject) => {
      let settled = false;
      const failOnce = (err: DockerMtlsError, beforeReject?: () => void) => {
        if (settled) return;
        settled = true;
        beforeReject?.();
        reject(err);
      };

      const req = https.request(
        this.buildHttpsOptions('POST', requestPath, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyString),
          Connection: 'Upgrade',
          Upgrade: 'tcp',
        }, true),
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', (err) => failOnce(this.dockerError('POST', requestPath, `Docker exec response error: ${err.message}`, { code: (err as NodeJS.ErrnoException).code })));
          res.on('end', () => {
            req.setTimeout(0);
            failOnce(this.dockerError('POST', requestPath, `Docker exec start expected HTTP 101 Upgrade, got ${res.statusCode ?? 'unknown'}: ${Buffer.concat(chunks).toString('utf8')}`, { statusCode: res.statusCode }));
          });
        },
      );

      req.setTimeout(this.timeoutMs, () => {
        failOnce(
          this.dockerError('POST', requestPath, `Docker exec upgrade timed out after ${this.timeoutMs}ms`, { code: 'ETIMEDOUT' }),
          () => req.destroy(),
        );
      });

      req.on('upgrade', (_res: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        req.setTimeout(0);
        if ('setTimeout' in socket && typeof (socket as { setTimeout?: unknown }).setTimeout === 'function') {
          (socket as { setTimeout: (msecs: number) => void }).setTimeout(0);
        }

        const outputStream = new PassThrough();
        let demuxRemainder: Buffer = Buffer.alloc(0);
        const pushIncoming = (chunk: Buffer) => {
          if (chunk.length === 0) return;
          if (tty) {
            outputStream.write(chunk);
            return;
          }
          const combined = demuxRemainder.length > 0 ? Buffer.concat([demuxRemainder, chunk]) : chunk;
          const { frames, remainder } = demuxDockerStreamChunk(combined);
          demuxRemainder = remainder;
          for (const frame of frames) outputStream.write(frame);
        };

        if (head?.length) pushIncoming(head);
        socket.on('data', (chunk: Buffer) => {
          try {
            pushIncoming(chunk);
          } catch (err) {
            socket.destroy();
            emitDeferredStreamError(outputStream, this.dockerError('POST', requestPath, `Docker exec stream demux error: ${(err as Error).message}`, { code: 'DEMUX_ERROR' }));
          }
        });
        socket.on('end', () => outputStream.end());
        socket.on('close', () => { if (!outputStream.writableEnded) outputStream.end(); });
        socket.on('error', (err) =>
          emitDeferredStreamError(outputStream, this.dockerError('POST', requestPath, `Docker exec stream error: ${err.message}`, { code: (err as NodeJS.ErrnoException).code })),
        );

        resolve({
          execId,
          tty,
          stream: outputStream,
          write: (data: string | Buffer) => (!socket.destroyed && socket.writable ? socket.write(data) : false),
          close: () => {
            if (!socket.destroyed) socket.destroy();
            if (!outputStream.destroyed) outputStream.destroy();
          },
        });
      });

      req.on('error', (err) =>
        failOnce(err instanceof DockerMtlsError ? err : this.dockerError('POST', requestPath, `Docker exec request failed: ${err.message}`, { code: (err as NodeJS.ErrnoException).code })),
      );
      req.end(bodyString);
    });
  }

  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    if (!Number.isInteger(cols) || cols < 10 || cols > 500 || !Number.isInteger(rows) || rows < 4 || rows > 200) {
      throw new Error('Terminal resize dimensions must be integers (cols 10..500, rows 4..200).');
    }
    await this.requestRaw('POST', `/exec/${encodeURIComponent(execId)}/resize?w=${cols}&h=${rows}`, {
      allowedStatusCodes: [200, 201, 204],
    });
  }

  inspectExec(execId: string): Promise<DockerExecInspectResult> {
    return this.requestJson<DockerExecInspectResult>('GET', `/exec/${encodeURIComponent(execId)}/json`);
  }

  /** Executes a short-lived privileged host-maintenance command over mTLS (using `chroot /host`). */
  async runHostMaintenanceCommand(options: {
    image: string; command: string[]; registryAuth?: DockerRegistryAuth; timeoutMs?: number;
  }): Promise<{ exitCode: number; output: string }> {
    const rawImage = options.image.trim();
    if (!rawImage) throw new Error('Host maintenance helper image is required.');
    const image = this.normalizeImageRef(rawImage);
    try { await this.requestRaw('GET', `/images/${encodeURIComponent(image)}/json`); }
    catch { await this.pullImage(image, options.registryAuth); }

    const name = `cr-maint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const created = await this.requestJson<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
      body: {
        Image: image, Entrypoint: ['/bin/sh', '-c'], Cmd: options.command, Tty: true,
        Labels: { 'cyber-range.managed': 'true', 'cyber-range.role': 'host-maintenance' },
        HostConfig: { NetworkMode: 'host', PidMode: 'host', UsernsMode: 'host', Privileged: true, Binds: ['/:/host'] },
      },
      timeoutMs: options.timeoutMs ?? 30_000,
    });
    const containerId = created.Id;
    try {
      const cid = encodeURIComponent(containerId);
      await this.requestRaw('POST', `/containers/${cid}/start`, { allowedStatusCodes: [204, 304], timeoutMs: options.timeoutMs ?? 30_000 });
      const waitJson = await this.requestJson<{ StatusCode?: number }>('POST', `/containers/${cid}/wait`, { timeoutMs: options.timeoutMs ?? 60_000 });
      const logsRes = await this.requestRaw('GET', `/containers/${cid}/logs?stdout=true&stderr=true`, { timeoutMs: 15_000 });
      return { exitCode: typeof waitJson.StatusCode === 'number' ? waitJson.StatusCode : 1, output: logsRes.body.replace(/\r/g, '').trim() };
    } finally {
      await this.removeContainer(containerId, { force: true, removeVolumes: true }).catch(() => undefined);
    }
  }

  private async requestJson<T>(method: string, path: string, options?: RawRequestOptions): Promise<T> {
    const res = await this.requestRaw(method, path, options);
    if (!res.body.trim()) return {} as T;
    try {
      return JSON.parse(res.body) as T;
    } catch {
      throw new DockerMtlsError({
        message: 'Docker API returned invalid JSON payload',
        method,
        path,
        statusCode: res.statusCode,
        code: 'INVALID_JSON',
      });
    }
  }

  private isRetryableDockerError(method: string, path: string, error: unknown, retryPreResponseConnect?: boolean): boolean {
    if (!(error instanceof DockerMtlsError) || error.statusCode !== undefined) return false;
    if (!error.code || !TRANSIENT_DOCKER_ERROR_CODES.has(error.code)) return false;
    if (method.toUpperCase() === 'GET') return true;
    return Boolean(retryPreResponseConnect && path.startsWith('/images/create') && error.beforeResponse === true);
  }

  private async requestRaw(
    method: string,
    path: string,
    options?: RawRequestOptions,
  ): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
    const maxAttempts = 1 + this.maxIdempotentRetries;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.requestRawOnce(method, path, options);
      } catch (error) {
        lastError = error;
        if (attempt >= maxAttempts || !this.isRetryableDockerError(method, path, error, options?.retryPreResponseConnect)) {
          throw error;
        }
        const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  private requestRawOnce(
    method: string,
    path: string,
    options?: RawRequestOptions,
  ): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
    const fullPath = options?.skipApiPrefix ? path : `/${this.apiVersion}${path}`;
    const effectiveTimeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const bodyString = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options?.headers ?? {}),
      ...(bodyString !== undefined
        ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bodyString)) }
        : {}),
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let responseReceived = false;
      let req: http.ClientRequest | undefined;
      const failOnce = (err: DockerMtlsError, beforeReject?: () => void) => {
        if (settled) return;
        settled = true;
        req?.setTimeout?.(0);
        beforeReject?.();
        reject(err);
      };

      req = this.requestImpl(this.buildHttpsOptions(method, fullPath, headers), (res) => {
        responseReceived = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err) =>
          failOnce(this.dockerError(method, path, `Docker API ${method} ${path} response stream error: ${err.message}`, {
            statusCode: res.statusCode, code: (err as NodeJS.ErrnoException).code, beforeResponse: false,
          })),
        );
        res.on('close', () => {
          if (!res.complete) {
            failOnce(this.dockerError(method, path, `Docker API ${method} ${path} connection closed prematurely`, {
              statusCode: res.statusCode, code: 'ECONNRESET', beforeResponse: false,
            }));
          }
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          req?.setTimeout?.(0);
          const statusCode = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8');
          const ok = options?.allowedStatusCodes ? options.allowedStatusCodes.includes(statusCode) : statusCode >= 200 && statusCode < 300;
          if (!ok) {
            let detail = body;
            try {
              const parsed = JSON.parse(body) as { message?: string };
              if (typeof parsed.message === 'string') detail = parsed.message;
            } catch { /* keep raw body text; DockerMtlsError sanitizes secrets */ }
            reject(this.dockerError(method, path, `Docker API ${method} ${path} failed (${statusCode}): ${detail}`, { statusCode, beforeResponse: false }));
            return;
          }
          resolve({ statusCode, body, headers: res.headers });
        });
      });

      req.setTimeout(effectiveTimeoutMs, () => {
        failOnce(
          this.dockerError(method, path, `Docker API ${method} ${path} timed out after ${effectiveTimeoutMs}ms`, {
            code: 'ETIMEDOUT', beforeResponse: !responseReceived,
          }),
          () => req?.destroy(),
        );
      });

      req.on('error', (err) =>
        failOnce(err instanceof DockerMtlsError ? err : this.dockerError(method, path, `Docker API ${method} ${path} transport error: ${err.message}`, {
          code: (err as NodeJS.ErrnoException).code, beforeResponse: !responseReceived,
        })),
      );
      req.end(bodyString);
    });
  }
}
