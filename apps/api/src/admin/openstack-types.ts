import { createHash, X509Certificate } from 'node:crypto';
import {
  IPV4_STRICT_PATTERN, isBlockedMetadataHost, isForbiddenRemoteEndpointHost,
  isValidIpv4OrIpv6Cidr as isValidCidr, isWildcardCidr, parseIpv4CidrRange,
} from '@aliyun-cyber-range/scenario-runtime/compiled';

export { isBlockedMetadataHost, isForbiddenRemoteEndpointHost, isValidCidr, isWildcardCidr };

export type OpenStackAuthType = 'application_credential' | 'password';
export type OpenStackEndpointInterface = 'public' | 'internal';
export type OpenStackTargetAccessMode = 'direct_fip' | 'platform_port_mapping';
export type OpenStackContainerRegistryType = 'harbor' | 'oci_registry';
export type OpenStackServiceType = 'identity' | 'compute' | 'network' | 'image' | 'volumev3';
export type OpenStackEndpointOverrideKey = OpenStackServiceType | 'objectStore';
export type OpenStackEndpointOverrides = Partial<Record<OpenStackEndpointOverrideKey, string>>;

export type OpenStackContainerRegistryConfig = {
  type?: OpenStackContainerRegistryType;
  url?: string;
  pullHost?: string;
  project?: string;
  username?: string;
  /** Write-only on input; NEVER returned in API responses or logs. */
  password?: string;
  /** Encrypted at rest in DB JSON; NEVER returned in API responses or logs. */
  encryptedPassword?: string;
  /** Read-only indicator returned in API responses. */
  hasPassword?: boolean;
  caCertPem?: string;
  insecureSkipVerify?: boolean;
};

export type OpenStackContainerHostPoolConfig = {
  managementNetworkId?: string;
  managementSubnetId?: string;
  managementSubnetCidr?: string;
  managementSecurityGroupId?: string;
  goldenImageId?: string;
  flavorName?: string;
  availabilityZone?: string;
  externalPlatformMode?: boolean;
  platformSourceCidrs?: string[];
  controlPlaneCidrs?: string[];
  bootstrapEndpointUrl?: string;
  registryPullHost?: string;
  registryCaCertPem?: string;
};

export type OpenStackProviderConfig = {
  authUrl: string;
  authType: OpenStackAuthType;
  projectId?: string;
  projectName?: string;
  userDomainName?: string;
  projectDomainName?: string;
  externalNetworkId?: string;
  externalNetworkName?: string;
  insecure?: boolean;
  caCert?: string;
  novncPublicBaseUrl?: string;
  novncUpstreamUrl?: string;
  swiftPublicBaseUrl?: string;
  swiftBrowserDirect?: boolean;
  containerHostPool?: OpenStackContainerHostPoolConfig;
  containerRegistry?: OpenStackContainerRegistryConfig;
  dnsNameservers?: string[];
  bootFromVolume?: boolean;
  endpointInterface?: OpenStackEndpointInterface;
  powerStopMode?: 'os-stop' | 'shelve';
  endpointOverrides?: OpenStackEndpointOverrides;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformIngressHost?: string;
};

export type OpenStackClientConfig = {
  authUrl: string;
  authType: OpenStackAuthType;
  /** Application Credential ID (for application_credential) or username (for password). */
  accessKeyId: string;
  /** Application Credential Secret (for application_credential) or password (for password). */
  accessKeySecret: string;
  regionId?: string;
  projectId?: string;
  projectName?: string;
  userDomainName?: string;
  projectDomainName?: string;
  insecure?: boolean;
  caCert?: string;
  novncPublicBaseUrl?: string;
  endpointInterface?: OpenStackEndpointInterface;
  endpointOverrides?: OpenStackEndpointOverrides;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
};

export type OpenStackCatalogEndpoint = { id?: string; interface: string; region: string | null; region_id?: string | null; url: string };
export type OpenStackCatalogService = { id?: string; type: string; name?: string; endpoints: OpenStackCatalogEndpoint[] };

export type OpenStackAuthSession = {
  token: string;
  expiresAt: Date;
  issuedAt?: Date;
  projectId: string;
  projectName?: string;
  userId?: string;
  userName?: string;
  catalog: OpenStackCatalogService[];
  resolvedRegion?: string;
  clockSkewSeconds?: number;
  clockSkewWarning?: string;
};

export type OpenStackCredentialValidationResult = {
  valid: true;
  projectId: string;
  projectName?: string;
  userId?: string;
  userName?: string;
  accountUid: string;
  regions: string[];
  services: string[];
  expiresAt: string;
  clockSkewSeconds?: number;
  clockSkewWarning?: string;
};

export type OpenStackRegion = { id: string; description?: string; parentRegionId?: string | null };
export type OpenStackAvailabilityZone = { zoneName: string; available: boolean; hosts?: Record<string, unknown> };

export type OpenStackFlavor = {
  id: string; name: string; vcpus: number; ram: number; disk: number;
  swap?: number | string; ephemeral?: number; isPublic?: boolean; disabled?: boolean;
  extraSpecs?: Record<string, string>;
};

export function sortOpenStackFlavors<T extends Pick<OpenStackFlavor, 'vcpus' | 'ram' | 'disk' | 'name'> & { id?: string }>(flavors: readonly T[]): T[] {
  const num = (v: number) => (Number.isFinite(v) ? v : 0);
  return [...flavors].sort(
    (a, b) => num(a.vcpus) - num(b.vcpus) || num(a.ram) - num(b.ram) || num(a.disk) - num(b.disk) ||
      String(a.name ?? '').localeCompare(String(b.name ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? '')),
  );
}

export type OpenStackComputeLimits = {
  maxTotalCores: number; totalCoresUsed: number; maxTotalRAMSize: number; totalRAMUsed: number;
  maxTotalInstances: number; totalInstancesUsed: number; maxTotalKeypairs?: number;
  maxSecurityGroups?: number; maxTotalFloatingIps?: number;
};

export type OpenStackQuotaUsage = { limit: number; used: number; reserved: number };
export type OpenStackNetworkQuotaDetails = {
  router: OpenStackQuotaUsage; network: OpenStackQuotaUsage; subnet: OpenStackQuotaUsage;
  port: OpenStackQuotaUsage; floatingip: OpenStackQuotaUsage;
  securityGroup: OpenStackQuotaUsage; securityGroupRule: OpenStackQuotaUsage;
};

export type OpenStackVolumeLimits = {
  maxTotalVolumes: number; totalVolumesUsed: number; maxTotalVolumeGigabytes: number;
  totalGigabytesUsed: number; maxTotalSnapshots?: number; totalSnapshotsUsed?: number;
};

export type OpenStackServerAddress = { addr: string; version: number; type?: string; macAddr?: string };
export type OpenStackServer = {
  id: string; name: string; status: string; vmState?: string | null; taskState?: string | null;
  powerState?: number; availabilityZone?: string | null; hostId?: string | null;
  flavor?: { id?: string; originalName?: string; vcpus?: number; ram?: number; disk?: number };
  imageId?: string | null; addresses: Record<string, OpenStackServerAddress[]>;
  metadata: Record<string, string>; created?: string; updated?: string;
  fault?: { code?: number; message?: string; details?: string };
};

export type OpenStackServerAction = 'os-start' | 'os-stop' | 'reboot' | 'shelve' | 'unshelve' | 'rebuild';
export type OpenStackServerActionOptions = {
  rebootType?: 'SOFT' | 'HARD';
  rebuild?: { imageRef: string; name?: string; adminPass?: string; metadata?: Record<string, string>; userData?: string };
};

export type OpenStackCreateImageResult = { imageId: string; location?: string };
export type OpenStackNoVncConsole = { type: string; protocol?: string; url: string };
export type OpenStackVolumeAttachment = { id: string; volumeId: string; serverId: string; device?: string; deleteOnTermination?: boolean; tag?: string | null };

export type OpenStackNetwork = {
  id: string; name: string; description?: string; status?: string; adminStateUp?: boolean;
  shared?: boolean; external?: boolean; projectId?: string; subnets: string[]; tags: string[];
  availabilityZones?: string[];
};

export type OpenStackSubnet = {
  id: string; name: string; description?: string; networkId: string; cidr: string; ipVersion: number;
  gatewayIp?: string | null; enableDhcp?: boolean; dnsNameservers: string[]; projectId?: string; tags?: string[];
};

export type OpenStackPort = {
  id: string; name: string; description?: string; networkId: string; status?: string; deviceId?: string;
  deviceOwner?: string; macAddress?: string; fixedIps: Array<{ subnetId: string; ipAddress: string }>;
  securityGroups: string[]; projectId?: string; tags?: string[];
};

export type OpenStackRouter = {
  id: string; name: string; description?: string; status?: string; adminStateUp?: boolean;
  externalGatewayInfo?: { networkId: string; enableSnat?: boolean; externalFixedIps?: Array<{ subnetId?: string; ipAddress?: string }> } | null;
  projectId?: string; tags: string[];
};

export type OpenStackFloatingIp = {
  id: string; floatingIpAddress: string; fixedIpAddress?: string | null; floatingNetworkId: string;
  routerId?: string | null; portId?: string | null; status?: string; description?: string;
  projectId?: string; tags: string[];
};

export type OpenStackPortForwarding = {
  id: string; protocol: string; internalIpAddress: string; internalPort: number;
  internalPortId: string; externalPort: number; description?: string;
};

export type OpenStackSecurityGroup = {
  id: string; name: string; description?: string; projectId?: string;
  securityGroupRules: Array<Record<string, unknown>>; tags: string[];
};

export type OpenStackImage = {
  id: string; name: string; status: string; visibility?: string; diskFormat?: string | null;
  containerFormat?: string | null; minDisk?: number; minRam?: number; size?: number | null;
  virtualSize?: number | null; checksum?: string | null; osType?: string | null; osDistro?: string | null;
  architecture?: string | null; hwFirmwareType?: string | null; owner?: string | null;
  protected?: boolean; tags: string[]; createdAt?: string; updatedAt?: string;
  properties: Record<string, unknown>;
};

export type OpenStackCreateImageInput = {
  name: string; diskFormat: string; containerFormat?: string;
  visibility?: 'private' | 'shared' | 'community' | 'public';
  minDisk?: number; minRam?: number; osType?: string; osDistro?: string; architecture?: string;
  hwFirmwareType?: string; tags?: string[]; properties?: Record<string, string | number | boolean>;
};

export type OpenStackVolume = {
  id: string; name?: string | null; status: string; size: number; volumeType?: string | null;
  availabilityZone?: string | null; bootable?: boolean; encrypted?: boolean; snapshotId?: string | null;
  attachments: Array<{ id?: string; serverId?: string; device?: string; volumeId?: string }>;
  metadata: Record<string, string>; createdAt?: string; updatedAt?: string;
};

export type OpenStackSnapshot = {
  id: string; name?: string | null; status: string; volumeId: string; size: number;
  description?: string | null; metadata: Record<string, string>; createdAt?: string; updatedAt?: string;
};

export type OpenStackDeleteOptions = { regionId?: string; ignoreNotFound?: boolean };
export type OpenStackUploadStreamData = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | Uint8Array | Buffer;

// ==================== Schema & Validation Helpers ====================

const OPENSTACK_UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPENSTACK_HEX_ID_PATTERN = /^[0-9a-f]{32}$/i;
const OPENSTACK_REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const OPENSTACK_ZONE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const CONTAINER_REGISTRY_PROJECT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const SHELL_META_OR_CONTROL_PATTERN = /[\r\n\t\0;|&$`"'<>\\]/;
const DNS_LABEL_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ENDPOINT_OVERRIDE_KEYS = new Set<OpenStackEndpointOverrideKey>(['identity', 'compute', 'network', 'image', 'volumev3', 'objectStore']);

function asPlainObject(raw: unknown, errorMessage: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(errorMessage);
  return raw as Record<string, unknown>;
}

function compactObject<T extends Record<string, unknown>>(obj: T): T {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) result[k] = v;
  return result as T;
}

function makeStringReader(input: Record<string, unknown>, prefix: string, lang: 'en' | 'zh' = 'zh') {
  return (key: string, maxLength = 256): string | undefined => {
    const val = input[key];
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val !== 'string') throw new Error(lang === 'en' ? `${prefix}.${key} must be a string` : `${prefix}.${key} 必须是字符串`);
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) throw new Error(lang === 'en' ? `${prefix}.${key} exceeds maximum length` : `${prefix}.${key} 超过最大长度限制`);
    return trimmed;
  };
}

function readOptBool(input: Record<string, unknown>, key: string, err: string): boolean | undefined {
  const val = input[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') throw new Error(err);
  return val;
}

function readOptEnum<const T extends string>(input: Record<string, unknown>, key: string, allowed: readonly T[], err: string, ignoreEmpty = false): T | undefined {
  const val = input[key];
  if (val === undefined || (ignoreEmpty && (val === null || val === ''))) return undefined;
  if (typeof val !== 'string' || !allowed.includes(val as T)) throw new Error(err);
  return val as T;
}

function readOptUuid(readStr: (k: string, max?: number) => string | undefined, key: string, err: string): string | undefined {
  const value = readStr(key, 128);
  if (value && !isOpenStackIdentifier(value)) throw new Error(err);
  return value;
}

function readStrictCidrList(input: Record<string, unknown>, key: string, prefix: string, wildcardErr: string): string[] | undefined {
  const raw = input[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) throw new Error(`${prefix}.${key} 必须是最多 32 项的 CIDR 数组`);
  const cleaned: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new Error(`${prefix}.${key} 包含无效条目`);
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!isValidCidr(trimmed)) throw new Error(`${prefix}.${key} 包含无效的 CIDR：${trimmed}`);
    if (isWildcardCidr(trimmed)) throw new Error(wildcardErr);
    cleaned.push(trimmed);
  }
  return cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

function parseValidatedHttpUrl(
  raw: string,
  err: { invalid: string; protocol: string; credentials: string; queryOrHash?: string; forbiddenHost?: string; metadataHost?: string },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(err.invalid);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(err.protocol);
  if (parsed.username || parsed.password) throw new Error(err.credentials);
  if (err.queryOrHash && (parsed.search || parsed.hash)) throw new Error(err.queryOrHash);
  if (err.metadataHost && isBlockedMetadataHost(parsed.hostname)) throw new Error(err.metadataHost);
  if (err.forbiddenHost && isForbiddenRemoteEndpointHost(parsed.hostname)) throw new Error(err.forbiddenHost);
  return parsed;
}

// ==================== Public Normalizers & Validators ====================

export const isOpenStackUuidV4 = (value: unknown): value is string =>
  typeof value === 'string' && OPENSTACK_UUID_V4_PATTERN.test(value.trim());

/** Validates canonical UUIDv4 (Nova/Neutron/Glance/Cinder) or 32-char hex UUIDs (Keystone v3). */
export const isOpenStackIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && (OPENSTACK_UUID_V4_PATTERN.test(value.trim()) || OPENSTACK_HEX_ID_PATTERN.test(value.trim()));

export const isOpenStackRegionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && OPENSTACK_REGION_PATTERN.test(value);

export const isOpenStackZoneId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 80 && OPENSTACK_ZONE_PATTERN.test(value);

export function normalizeOpenStackAuthUrl(authUrl: string): string {
  if (typeof authUrl !== 'string' || !authUrl.trim()) throw new Error('OpenStack authUrl is required');
  const parsed = parseValidatedHttpUrl(authUrl.trim(), {
    invalid: 'OpenStack authUrl must be a valid HTTP or HTTPS URL',
    protocol: 'OpenStack authUrl must use http or https protocol',
    credentials: 'OpenStack authUrl must not embed credentials',
    queryOrHash: 'OpenStack authUrl must not contain query parameters or fragments',
    metadataHost: 'OpenStack authUrl must not target cloud metadata endpoints',
  });
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeOpenStackKeystoneV3Url(authUrl: string): string {
  const normalized = normalizeOpenStackAuthUrl(authUrl);
  return /\/v3(?:\/.*)?$/.test(normalized) ? normalized : `${normalized}/v3`;
}

export function buildOpenStackAccountUid(authUrl: string, projectId: string): string {
  const normalizedUrl = normalizeOpenStackKeystoneV3Url(authUrl);
  const trimmedProjectId = typeof projectId === 'string' ? projectId.trim().toLowerCase() : '';
  if (!trimmedProjectId || /\s/.test(trimmedProjectId) || trimmedProjectId.length > 128) {
    throw new Error('OpenStack projectId is required to build accountUid');
  }
  return `${createHash('sha256').update(normalizedUrl).digest('hex').slice(0, 8)}:${trimmedProjectId}`;
}

export function normalizeOpenStackNoVncUpstreamUrl(raw: string): string {
  const parsed = new URL(normalizeOpenStackAuthUrl(raw));
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('noVNC 代理上游地址不能包含路径，请填写如 http://10.0.0.10:6080 或 https://novnc.example.com:6080');
  }
  if (isForbiddenRemoteEndpointHost(parsed.hostname)) {
    throw new Error('noVNC 代理上游地址不能指向回环地址、云元数据地址或容器内部短名（如 localhost / 127.0.0.1 / api）');
  }
  return parsed.origin;
}

export function validateStrictCertificatePemChain(raw: string, fieldLabel: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) throw new Error(`${fieldLabel} 不能为空`);
  const pemBlockPattern = /-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----/g;
  const blocks = normalized.match(pemBlockPattern);
  if (!blocks?.length) throw new Error(`${fieldLabel} 必须是完整的 X.509 PEM 证书（仅允许标准 BEGIN/END CERTIFICATE 块）`);
  if (normalized.replace(pemBlockPattern, '').trim().length > 0) {
    throw new Error(`${fieldLabel} 包含非证书正文内容，仅允许粘贴标准 X.509 PEM 证书块`);
  }
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new Error(`${fieldLabel} 包含无法解析或已损坏的 X.509 证书，请核对 PEM 内容`);
    }
  }
  return blocks.join('\n');
}

export function normalizeContainerHostRegistryPullHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s@#?\\]/.test(trimmed)) {
    throw new Error('容器宿主机 Registry 拉取地址（registryPullHost）格式无效，请填写如 registry.example.com:5050 或 10.37.129.2:8443');
  }
  if (!trimmed.includes('://') && (trimmed.includes('/') || trimmed.includes('..') || trimmed.startsWith('.') || trimmed.endsWith('.'))) {
    throw new Error('容器宿主机 Registry 拉取地址（registryPullHost）不能包含路径或非法点段，请填写合法的主机名或 IP:端口');
  }
  const parsed = parseValidatedHttpUrl(trimmed.includes('://') ? trimmed : `https://${trimmed}`, {
    invalid: '容器宿主机 Registry 拉取地址（registryPullHost）格式无效，请填写合法的主机名或 IP:端口',
    protocol: '容器宿主机 Registry 拉取地址仅支持主机名:端口或 HTTP(S) 地址',
    credentials: '容器宿主机 Registry 拉取地址不能包含凭据、路径或查询参数',
    queryOrHash: '容器宿主机 Registry 拉取地址不能包含凭据、路径或查询参数',
    forbiddenHost: '容器宿主机 Registry 拉取地址不能填写 localhost、127.0.0.1、::1、非法主机名或容器内部短名（如 registry:5000 / api:3001），请填写宿主机可达的域名或 IP:端口',
  });
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('容器宿主机 Registry 拉取地址不能包含凭据、路径或查询参数');
  }
  return parsed.host;
}

export function normalizeContainerHostBootstrapEndpointUrl(raw: string): string {
  let normalized: string;
  try {
    normalized = normalizeOpenStackAuthUrl(raw);
  } catch {
    throw new Error('容器宿主机引导回调地址（bootstrapEndpointUrl）必须是合法的 HTTP 或 HTTPS URL');
  }
  if (isForbiddenRemoteEndpointHost(new URL(normalized).hostname)) {
    throw new Error('容器宿主机引导回调地址不能填写 localhost、127.0.0.1、::1 或容器内部短名（如 api:3001 / registry:5000），请填写宿主机可达的平台访问地址');
  }
  return normalized;
}

export function normalizeContainerRegistryUrl(raw: string): string {
  if (typeof raw !== 'string') throw new Error('容器镜像仓库地址（containerRegistry.url）必须是字符串');
  if (SHELL_META_OR_CONTROL_PATTERN.test(raw)) throw new Error('容器镜像仓库地址包含非法控制字符或特殊字符');
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) throw new Error('容器镜像仓库地址不能为空且不能包含空白字符');
  const parsed = parseValidatedHttpUrl(trimmed, {
    invalid: '容器镜像仓库地址必须是合法的 HTTP 或 HTTPS URL（如 https://harbor.example.internal）',
    protocol: '容器镜像仓库地址仅支持 http:// 或 https:// 协议',
    credentials: '容器镜像仓库地址禁止内嵌用户名或密码，请使用独立的用户名/密码字段',
    queryOrHash: '容器镜像仓库地址不能包含查询参数或锚点',
    forbiddenHost: '容器镜像仓库地址禁止指向回环地址、链路本地/云元数据地址（169.254.169.254）或容器内部短名（如 localhost / 127.0.0.1 / registry）',
  });
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeContainerRegistryProject(raw: string): string {
  if (typeof raw !== 'string') throw new Error('容器镜像仓库默认项目名（containerRegistry.project）必须是字符串');
  if (SHELL_META_OR_CONTROL_PATTERN.test(raw)) throw new Error('容器镜像仓库默认项目名包含非法字符');
  const trimmed = raw.trim();
  if (!CONTAINER_REGISTRY_PROJECT_PATTERN.test(trimmed)) {
    throw new Error('容器镜像仓库默认项目名仅允许小写字母、数字和 ._-（1-63 位且以小写字母或数字开头）');
  }
  return trimmed;
}

export function normalizePlatformIngressHost(raw: string): string {
  if (typeof raw !== 'string') throw new Error('OpenStack providerConfig.platformIngressHost 必须是字符串');
  if (/[\r\n]/.test(raw)) throw new Error('平台统一入口主机名（platformIngressHost）不能包含换行符');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('平台统一入口主机名（platformIngressHost）不能为空');
  if (trimmed.length > 253) throw new Error('平台统一入口主机名（platformIngressHost）长度不能超过 253 字符');
  if (/\s/.test(trimmed) || trimmed.includes('://') || /[/?#@:]/.test(trimmed)) {
    throw new Error('平台统一入口主机名（platformIngressHost）仅支持纯域名或 IPv4（如 39.107.114.93、range.school.edu、localhost），禁止包含协议、路径、端口或空白字符');
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === 'localhost' || IPV4_STRICT_PATTERN.test(lowered) || DNS_LABEL_HOST_PATTERN.test(lowered)) return lowered;
  throw new Error('平台统一入口主机名（platformIngressHost）格式无效，请填写合法域名或 IPv4 地址');
}

export function rewriteNoVncConsoleUrl(consoleUrl: string, novncPublicBaseUrl?: string): string {
  const target = parseValidatedHttpUrl(consoleUrl.trim(), {
    invalid: 'OpenStack noVNC console URL is invalid',
    protocol: 'OpenStack noVNC console URL must use http or https protocol',
    credentials: 'OpenStack noVNC console URL must not embed credentials',
  });
  if (!novncPublicBaseUrl?.trim()) return target.toString();

  const publicBase = new URL(normalizeOpenStackAuthUrl(novncPublicBaseUrl));
  const basePath = publicBase.pathname.replace(/\/+$/, '');
  const rewritten = new URL(publicBase.origin);
  rewritten.pathname =
    basePath && !target.pathname.startsWith(`${basePath}/`) && target.pathname !== basePath
      ? `${basePath}${target.pathname.startsWith('/') ? '' : '/'}${target.pathname}`
      : target.pathname;
  rewritten.search = target.search;
  rewritten.hash = target.hash;

  const subpathPrefix = basePath.replace(/^\/+|\/+$/g, '');
  if (subpathPrefix) {
    if (rewritten.searchParams.has('path')) {
      const wsPath = (rewritten.searchParams.get('path') ?? '').replace(/^\/+/, '');
      if (wsPath !== subpathPrefix && !wsPath.startsWith(`${subpathPrefix}/`)) {
        rewritten.searchParams.set('path', `${subpathPrefix}/${wsPath}`);
      }
    } else if (rewritten.searchParams.has('token')) {
      const token = rewritten.searchParams.get('token') ?? '';
      rewritten.searchParams.set('path', token ? `${subpathPrefix}/websockify?token=${encodeURIComponent(token)}` : `${subpathPrefix}/websockify`);
    }
  }
  return rewritten.toString();
}

// ==================== Config Sanitizers & Secret Masking ====================

export function sanitizeOpenStackContainerRegistryConfig(raw: unknown): OpenStackContainerRegistryConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const input = asPlainObject(raw, 'OpenStack providerConfig.containerRegistry 必须是对象');
  const readStr = makeStringReader(input, 'containerRegistry', 'zh');
  const type = readOptEnum(input, 'type', ['harbor', 'oci_registry'] as const, 'containerRegistry.type 必须是 harbor 或 oci_registry', true) ?? 'harbor';
  const [rawUrl, rawPullHost, rawProject, username] = [readStr('url', 512), readStr('pullHost', 256), readStr('project', 64), readStr('username', 128)];

  if (input.password !== undefined && input.password !== null && typeof input.password !== 'string') {
    throw new Error('containerRegistry.password 必须是字符串');
  }
  const password = typeof input.password === 'string' && input.password !== '' && input.password !== '********' ? input.password : undefined;
  if (password && (password.length > 256 || /[\r\n\0]/.test(password))) throw new Error('containerRegistry.password 长度超限或包含非法换行符');
  // Harbor robot accounts legitimately use `$` and `+` (e.g. `robot$cyber-range+platform`).
  if (username && /[\r\n\t\0\s;|&`"'<>\\]/.test(username)) throw new Error('containerRegistry.username 包含非法控制字符或特殊字符');

  const rawCa = readStr('caCertPem', 32_768);
  const caCertPem = rawCa ? validateStrictCertificatePemChain(rawCa, 'containerRegistry.caCertPem') : undefined;
  const insecureSkipVerify = readOptBool(input, 'insecureSkipVerify', 'containerRegistry.insecureSkipVerify 必须是布尔值');

  if (!rawUrl) {
    if (rawPullHost || rawProject || username || password || caCertPem) {
      throw new Error('配置容器镜像仓库时必须填写仓库地址（containerRegistry.url）');
    }
    return undefined;
  }
  if (rawPullHost && SHELL_META_OR_CONTROL_PATTERN.test(rawPullHost)) {
    throw new Error('容器镜像仓库宿主机拉取地址（containerRegistry.pullHost）包含非法字符');
  }
  return compactObject<OpenStackContainerRegistryConfig>({
    type,
    url: normalizeContainerRegistryUrl(rawUrl),
    pullHost: rawPullHost ? normalizeContainerHostRegistryPullHost(rawPullHost) : undefined,
    project: rawProject ? normalizeContainerRegistryProject(rawProject) : type === 'harbor' ? 'cyber-range' : undefined,
    username, password, caCertPem,
    insecureSkipVerify: insecureSkipVerify ?? false,
  });
}

function sanitizeOpenStackContainerHostPoolConfig(raw: unknown): OpenStackContainerHostPoolConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const input = asPlainObject(raw, 'OpenStack providerConfig.containerHostPool 必须是对象');
  const readStr = makeStringReader(input, 'containerHostPool', 'zh');
  const managementSubnetCidr = readStr('managementSubnetCidr', 64);
  if (managementSubnetCidr && !parseIpv4CidrRange(managementSubnetCidr)) {
    throw new Error('containerHostPool.managementSubnetCidr 必须是有效的 IPv4 CIDR（如 10.90.0.0/24）');
  }
  const [bootstrapRaw, pullHostRaw, caRaw] = [readStr('bootstrapEndpointUrl', 512), readStr('registryPullHost', 256), readStr('registryCaCertPem', 32_768)];
  const sanitized = compactObject<OpenStackContainerHostPoolConfig>({
    managementNetworkId: readOptUuid(readStr, 'managementNetworkId', 'containerHostPool.managementNetworkId 必须是有效的 OpenStack UUID'),
    managementSubnetId: readOptUuid(readStr, 'managementSubnetId', 'containerHostPool.managementSubnetId 必须是有效的 OpenStack UUID'),
    managementSubnetCidr,
    managementSecurityGroupId: readOptUuid(readStr, 'managementSecurityGroupId', 'containerHostPool.managementSecurityGroupId 必须是有效的 OpenStack UUID'),
    goldenImageId: readOptUuid(readStr, 'goldenImageId', 'containerHostPool.goldenImageId 必须是有效的 OpenStack UUID'),
    flavorName: readStr('flavorName', 128),
    availabilityZone: readStr('availabilityZone', 128),
    externalPlatformMode: readOptBool(input, 'externalPlatformMode', 'containerHostPool.externalPlatformMode 必须是布尔值'),
    platformSourceCidrs: readStrictCidrList(
      input, 'platformSourceCidrs', 'containerHostPool',
      '容器宿主机平台出口源 IP 白名单（platformSourceCidrs）严禁填写 0.0.0.0/0、::/0 或任何 /0 通配网段，请填写精确的平台出口 CIDR（如 x.x.x.x/32）',
    ),
    controlPlaneCidrs: readStrictCidrList(
      input, 'controlPlaneCidrs', 'containerHostPool',
      '容器宿主机控制面网段（controlPlaneCidrs）严禁填写 0.0.0.0/0、::/0 或任何 /0 通配网段',
    ),
    bootstrapEndpointUrl: bootstrapRaw ? normalizeContainerHostBootstrapEndpointUrl(bootstrapRaw) : undefined,
    registryPullHost: pullHostRaw ? normalizeContainerHostRegistryPullHost(pullHostRaw) : undefined,
    registryCaCertPem: caRaw ? validateStrictCertificatePemChain(caRaw, 'containerHostPool.registryCaCertPem') : undefined,
  });
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeEndpointOverrides(raw: unknown, authUrl: string, endpointInterface?: OpenStackEndpointInterface): OpenStackEndpointOverrides | undefined {
  if (raw === undefined) return undefined;
  const overridesInput = asPlainObject(raw, 'OpenStack providerConfig.endpointOverrides must be an object');
  const sanitized: OpenStackEndpointOverrides = {};
  const authIsHttps = authUrl.startsWith('https://');
  for (const [key, rawUrl] of Object.entries(overridesInput)) {
    if (!ENDPOINT_OVERRIDE_KEYS.has(key as OpenStackEndpointOverrideKey)) {
      throw new Error(`OpenStack providerConfig.endpointOverrides contains unsupported service key '${key}'`);
    }
    if (rawUrl === undefined || rawUrl === null || rawUrl === '') continue;
    if (typeof rawUrl !== 'string') throw new Error(`OpenStack providerConfig.endpointOverrides.${key} must be a URL string`);
    const normalized = normalizeOpenStackAuthUrl(rawUrl);
    if (authIsHttps && endpointInterface !== 'internal' && !normalized.startsWith('https://')) {
      throw new Error(`OpenStack providerConfig.endpointOverrides.${key} cannot downgrade an HTTPS authUrl to plaintext HTTP without endpointInterface='internal'`);
    }
    sanitized[key as OpenStackEndpointOverrideKey] = normalized;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function sanitizeOpenStackProviderConfig(raw: unknown): OpenStackProviderConfig {
  const input = asPlainObject(raw, 'OpenStack providerConfig must be an object');
  const authUrl = normalizeOpenStackAuthUrl(String(input.authUrl ?? ''));
  const authType = readOptEnum(input, 'authType', ['application_credential', 'password'] as const, 'OpenStack authType must be application_credential or password');
  if (!authType) throw new Error('OpenStack authType must be application_credential or password');

  const readStr = makeStringReader(input, 'OpenStack providerConfig', 'en');
  const projectId = readOptUuid(readStr, 'projectId', 'OpenStack providerConfig.projectId must be a valid UUID or 32-char hex identifier');
  const projectName = readStr('projectName', 128);
  if (authType === 'password' && !projectId && !projectName) throw new Error('OpenStack password authentication requires projectId or projectName');

  const caCert = readStr('caCert', 32_768);
  if (caCert && !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(caCert)) {
    throw new Error('OpenStack providerConfig.caCert must be a valid PEM certificate');
  }

  let dnsNameservers: string[] | undefined;
  if (input.dnsNameservers !== undefined) {
    if (!Array.isArray(input.dnsNameservers) || input.dnsNameservers.length > 8) {
      throw new Error('OpenStack providerConfig.dnsNameservers must be an array of up to 8 IPv4 addresses');
    }
    dnsNameservers = input.dnsNameservers.map((entry) => {
      if (typeof entry !== 'string' || !IPV4_STRICT_PATTERN.test(entry.trim())) {
        throw new Error('OpenStack providerConfig.dnsNameservers contains an invalid IPv4 address');
      }
      return entry.trim();
    });
  }

  const endpointInterface = readOptEnum(input, 'endpointInterface', ['public', 'internal'] as const, 'OpenStack providerConfig.endpointInterface must be public or internal');
  let platformIngressHost: string | undefined;
  if (input.platformIngressHost !== undefined && input.platformIngressHost !== null && input.platformIngressHost !== '') {
    if (typeof input.platformIngressHost !== 'string') throw new Error('OpenStack providerConfig.platformIngressHost 必须是字符串');
    if (/[\r\n]/.test(input.platformIngressHost)) throw new Error('平台统一入口主机名（platformIngressHost）不能包含换行符');
    if (input.platformIngressHost.trim()) platformIngressHost = normalizePlatformIngressHost(input.platformIngressHost);
  }

  const [novncPublicRaw, novncUpstreamRaw, swiftPublicRaw] = [readStr('novncPublicBaseUrl', 512), readStr('novncUpstreamUrl', 512), readStr('swiftPublicBaseUrl', 512)];
  return compactObject<OpenStackProviderConfig>({
    authUrl, authType, projectId, projectName,
    userDomainName: readStr('userDomainName', 128),
    projectDomainName: readStr('projectDomainName', 128),
    externalNetworkId: readOptUuid(readStr, 'externalNetworkId', 'OpenStack providerConfig.externalNetworkId must be a valid OpenStack UUID'),
    externalNetworkName: readStr('externalNetworkName', 128),
    insecure: readOptBool(input, 'insecure', 'OpenStack providerConfig.insecure must be a boolean'),
    caCert,
    novncPublicBaseUrl: novncPublicRaw ? normalizeOpenStackAuthUrl(novncPublicRaw) : undefined,
    novncUpstreamUrl: novncUpstreamRaw ? normalizeOpenStackNoVncUpstreamUrl(novncUpstreamRaw) : undefined,
    swiftPublicBaseUrl: swiftPublicRaw ? normalizeOpenStackAuthUrl(swiftPublicRaw) : undefined,
    swiftBrowserDirect: readOptBool(input, 'swiftBrowserDirect', 'OpenStack providerConfig.swiftBrowserDirect must be a boolean'),
    containerHostPool: sanitizeOpenStackContainerHostPoolConfig(input.containerHostPool),
    containerRegistry: sanitizeOpenStackContainerRegistryConfig(input.containerRegistry),
    dnsNameservers,
    bootFromVolume: readOptBool(input, 'bootFromVolume', 'OpenStack providerConfig.bootFromVolume must be a boolean'),
    endpointInterface,
    powerStopMode: readOptEnum(input, 'powerStopMode', ['os-stop', 'shelve'] as const, 'OpenStack providerConfig.powerStopMode must be os-stop or shelve'),
    endpointOverrides: sanitizeEndpointOverrides(input.endpointOverrides, authUrl, endpointInterface),
    targetAccessMode: readOptEnum(input, 'targetAccessMode', ['direct_fip', 'platform_port_mapping'] as const, 'OpenStack providerConfig.targetAccessMode 必须是 direct_fip 或 platform_port_mapping', true),
    platformIngressHost,
  });
}

export function maskOpenStackProviderConfigForView(providerConfig: OpenStackProviderConfig | null | undefined): OpenStackProviderConfig | null {
  if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) return null;
  if (!providerConfig.containerRegistry) return { ...providerConfig };
  const { password: rawPassword, encryptedPassword, hasPassword: _ignored, ...publicRegistry } = providerConfig.containerRegistry;
  return { ...providerConfig, containerRegistry: { ...publicRegistry, hasPassword: Boolean(encryptedPassword || rawPassword) } };
}

export function redactCloudAccountAuditPayload<T extends Record<string, unknown>>(payload: T): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...payload };
  if ('accessKeySecret' in copy) copy.accessKeySecret = '[REDACTED]';
  if (copy.providerConfig && typeof copy.providerConfig === 'object' && !Array.isArray(copy.providerConfig)) {
    const cfg = { ...(copy.providerConfig as Record<string, unknown>) };
    if (cfg.containerRegistry && typeof cfg.containerRegistry === 'object' && !Array.isArray(cfg.containerRegistry)) {
      const reg = { ...(cfg.containerRegistry as Record<string, unknown>) };
      if ('password' in reg && reg.password) reg.password = '[REDACTED]';
      if ('encryptedPassword' in reg && reg.encryptedPassword) reg.encryptedPassword = '[REDACTED]';
      cfg.containerRegistry = reg;
    }
    copy.providerConfig = cfg;
  }
  return copy;
}
