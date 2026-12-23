import { createHash, X509Certificate } from 'node:crypto';

export type OpenStackAuthType = 'application_credential' | 'password';
export type OpenStackEndpointInterface = 'public' | 'internal';
export type OpenStackTargetAccessMode = 'direct_fip' | 'platform_port_mapping';
export type OpenStackContainerRegistryType = 'harbor' | 'oci_registry';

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

export type OpenStackEndpointOverrideKey =
  | 'identity'
  | 'compute'
  | 'network'
  | 'image'
  | 'volumev3'
  | 'objectStore';

export type OpenStackEndpointOverrides = Partial<Record<OpenStackEndpointOverrideKey, string>>;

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

export type OpenStackServiceType = 'identity' | 'compute' | 'network' | 'image' | 'volumev3';

export type OpenStackCatalogEndpoint = {
  id?: string;
  interface: string;
  region: string | null;
  region_id?: string | null;
  url: string;
};

export type OpenStackCatalogService = {
  id?: string;
  type: string;
  name?: string;
  endpoints: OpenStackCatalogEndpoint[];
};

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

export type OpenStackRegion = {
  id: string;
  description?: string;
  parentRegionId?: string | null;
};

export type OpenStackAvailabilityZone = {
  zoneName: string;
  available: boolean;
  hosts?: Record<string, unknown>;
};

export type OpenStackFlavor = {
  id: string;
  name: string;
  vcpus: number;
  ram: number;
  disk: number;
  swap?: number | string;
  ephemeral?: number;
  isPublic?: boolean;
  disabled?: boolean;
  extraSpecs?: Record<string, string>;
};

export function sortOpenStackFlavors<
  T extends Pick<OpenStackFlavor, 'vcpus' | 'ram' | 'disk' | 'name'> & { id?: string },
>(flavors: readonly T[]): T[] {
  return [...flavors].sort((left, right) => {
    const vcpuDiff =
      (Number.isFinite(left.vcpus) ? left.vcpus : 0) -
      (Number.isFinite(right.vcpus) ? right.vcpus : 0);
    if (vcpuDiff !== 0) return vcpuDiff;
    const ramDiff =
      (Number.isFinite(left.ram) ? left.ram : 0) -
      (Number.isFinite(right.ram) ? right.ram : 0);
    if (ramDiff !== 0) return ramDiff;
    const diskDiff =
      (Number.isFinite(left.disk) ? left.disk : 0) -
      (Number.isFinite(right.disk) ? right.disk : 0);
    if (diskDiff !== 0) return diskDiff;
    const nameDiff = String(left.name ?? '').localeCompare(String(right.name ?? ''));
    if (nameDiff !== 0) return nameDiff;
    return String(left.id ?? '').localeCompare(String(right.id ?? ''));
  });
}

export type OpenStackComputeLimits = {
  maxTotalCores: number;
  totalCoresUsed: number;
  maxTotalRAMSize: number;
  totalRAMUsed: number;
  maxTotalInstances: number;
  totalInstancesUsed: number;
  maxTotalKeypairs?: number;
  maxSecurityGroups?: number;
  maxTotalFloatingIps?: number;
};

export type OpenStackQuotaUsage = {
  limit: number;
  used: number;
  reserved: number;
};

export type OpenStackNetworkQuotaDetails = {
  router: OpenStackQuotaUsage;
  network: OpenStackQuotaUsage;
  subnet: OpenStackQuotaUsage;
  port: OpenStackQuotaUsage;
  floatingip: OpenStackQuotaUsage;
  securityGroup: OpenStackQuotaUsage;
  securityGroupRule: OpenStackQuotaUsage;
};

export type OpenStackVolumeLimits = {
  maxTotalVolumes: number;
  totalVolumesUsed: number;
  maxTotalVolumeGigabytes: number;
  totalGigabytesUsed: number;
  maxTotalSnapshots?: number;
  totalSnapshotsUsed?: number;
};

export type OpenStackServerAddress = {
  addr: string;
  version: number;
  type?: string;
  macAddr?: string;
};

export type OpenStackServer = {
  id: string;
  name: string;
  status: string;
  vmState?: string | null;
  taskState?: string | null;
  powerState?: number;
  availabilityZone?: string | null;
  hostId?: string | null;
  flavor?: {
    id?: string;
    originalName?: string;
    vcpus?: number;
    ram?: number;
    disk?: number;
  };
  imageId?: string | null;
  addresses: Record<string, OpenStackServerAddress[]>;
  metadata: Record<string, string>;
  created?: string;
  updated?: string;
  fault?: {
    code?: number;
    message?: string;
    details?: string;
  };
};

export type OpenStackServerAction =
  | 'os-start'
  | 'os-stop'
  | 'reboot'
  | 'shelve'
  | 'unshelve'
  | 'rebuild';

export type OpenStackServerActionOptions = {
  rebootType?: 'SOFT' | 'HARD';
  rebuild?: {
    imageRef: string;
    name?: string;
    adminPass?: string;
    metadata?: Record<string, string>;
    userData?: string;
  };
};

export type OpenStackCreateImageResult = {
  imageId: string;
  location?: string;
};

export type OpenStackNoVncConsole = {
  type: string;
  protocol?: string;
  url: string;
};

export type OpenStackVolumeAttachment = {
  id: string;
  volumeId: string;
  serverId: string;
  device?: string;
  deleteOnTermination?: boolean;
  tag?: string | null;
};

export type OpenStackNetwork = {
  id: string;
  name: string;
  description?: string;
  status?: string;
  adminStateUp?: boolean;
  shared?: boolean;
  external?: boolean;
  projectId?: string;
  subnets: string[];
  tags: string[];
  availabilityZones?: string[];
};

export type OpenStackSubnet = {
  id: string;
  name: string;
  description?: string;
  networkId: string;
  cidr: string;
  ipVersion: number;
  gatewayIp?: string | null;
  enableDhcp?: boolean;
  dnsNameservers: string[];
  projectId?: string;
  tags?: string[];
};

export type OpenStackPort = {
  id: string;
  name: string;
  description?: string;
  networkId: string;
  status?: string;
  deviceId?: string;
  deviceOwner?: string;
  macAddress?: string;
  fixedIps: Array<{ subnetId: string; ipAddress: string }>;
  securityGroups: string[];
  projectId?: string;
  tags?: string[];
};

export type OpenStackRouter = {
  id: string;
  name: string;
  description?: string;
  status?: string;
  adminStateUp?: boolean;
  externalGatewayInfo?: {
    networkId: string;
    enableSnat?: boolean;
    externalFixedIps?: Array<{ subnetId?: string; ipAddress?: string }>;
  } | null;
  projectId?: string;
  tags: string[];
};

export type OpenStackFloatingIp = {
  id: string;
  floatingIpAddress: string;
  fixedIpAddress?: string | null;
  floatingNetworkId: string;
  routerId?: string | null;
  portId?: string | null;
  status?: string;
  description?: string;
  projectId?: string;
  tags: string[];
};

export type OpenStackPortForwarding = {
  id: string;
  protocol: string;
  internalIpAddress: string;
  internalPort: number;
  internalPortId: string;
  externalPort: number;
  description?: string;
};

export type OpenStackSecurityGroup = {
  id: string;
  name: string;
  description?: string;
  projectId?: string;
  securityGroupRules: Array<Record<string, unknown>>;
  tags: string[];
};

export type OpenStackImage = {
  id: string;
  name: string;
  status: string;
  visibility?: string;
  diskFormat?: string | null;
  containerFormat?: string | null;
  minDisk?: number;
  minRam?: number;
  size?: number | null;
  virtualSize?: number | null;
  checksum?: string | null;
  osType?: string | null;
  osDistro?: string | null;
  architecture?: string | null;
  hwFirmwareType?: string | null;
  owner?: string | null;
  protected?: boolean;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
  properties: Record<string, unknown>;
};

export type OpenStackCreateImageInput = {
  name: string;
  diskFormat: string;
  containerFormat?: string;
  visibility?: 'private' | 'shared' | 'community' | 'public';
  minDisk?: number;
  minRam?: number;
  osType?: string;
  osDistro?: string;
  architecture?: string;
  hwFirmwareType?: string;
  tags?: string[];
  properties?: Record<string, string | number | boolean>;
};

export type OpenStackVolume = {
  id: string;
  name?: string | null;
  status: string;
  size: number;
  volumeType?: string | null;
  availabilityZone?: string | null;
  bootable?: boolean;
  encrypted?: boolean;
  snapshotId?: string | null;
  attachments: Array<{
    id?: string;
    serverId?: string;
    device?: string;
    volumeId?: string;
  }>;
  metadata: Record<string, string>;
  createdAt?: string;
  updatedAt?: string;
};

export type OpenStackSnapshot = {
  id: string;
  name?: string | null;
  status: string;
  volumeId: string;
  size: number;
  description?: string | null;
  metadata: Record<string, string>;
  createdAt?: string;
  updatedAt?: string;
};

export type OpenStackDeleteOptions = {
  regionId?: string;
  ignoreNotFound?: boolean;
};

export type OpenStackUploadStreamData =
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>
  | Uint8Array
  | Buffer;

const OPENSTACK_UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPENSTACK_HEX_ID_PATTERN = /^[0-9a-f]{32}$/i;
const OPENSTACK_REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const OPENSTACK_ZONE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV4_CIDR_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\/(?:[0-9]|[12]\d|3[0-2])$/;
const IPV6_CIDR_PATTERN = /^[0-9a-fA-F:]+\/(?:[0-9]|[1-9]\d|1[01]\d|12[0-8])$/;
const CONTAINER_INTERNAL_SHORT_HOSTS = new Set([
  'registry',
  'api',
  'web',
  'mcp',
  'keycloak',
  'postgres',
  'keycloak-postgres',
  'caddy',
  'caddy-direct',
  'provisioner-worker',
  'billing-worker',
]);

export function isValidCidr(value: string): boolean {
  const trimmed = value.trim();
  if (IPV4_CIDR_PATTERN.test(trimmed)) return true;
  if (trimmed.includes(':') && IPV6_CIDR_PATTERN.test(trimmed)) return true;
  return false;
}

/**
 * Detects any wildcard `/0` CIDR prefix (including non-canonical forms like `10.0.0.0/0` or `0:0:0:0:0:0:0:0/0`).
 */
export function isWildcardCidr(value: string): boolean {
  const trimmed = value.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx < 0) return false;
  const prefix = trimmed.slice(slashIdx + 1).trim();
  return /^0+$/.test(prefix);
}

function expandIpv6Groups(rawIp: string): number[] | null {
  if (!rawIp.includes(':')) return null;
  let work = rawIp;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!IPV4_PATTERN.test(tail)) return null;
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parts = work.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 0) return null;
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function extractMappedIpv4FromIpv6Groups(groups: number[]): string | null {
  const isMapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (!isMapped) return null;
  const hi = groups[6]!;
  const lo = groups[7]!;
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isForbiddenIpv4Address(ipv4: string): boolean {
  return (
    ipv4.startsWith('127.') ||
    ipv4.startsWith('0.') ||
    ipv4.startsWith('169.254.') ||
    isBlockedMetadataHost(ipv4)
  );
}

const VALID_MULTI_LABEL_DNS_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isForbiddenRemoteEndpointHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return true;
  if (
    normalized.includes('/') ||
    normalized.includes('\\') ||
    normalized.includes('..') ||
    normalized.startsWith('.') ||
    normalized.endsWith('.')
  ) {
    return true;
  }
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    isForbiddenIpv4Address(normalized) ||
    isBlockedMetadataHost(normalized)
  ) {
    return true;
  }
  if (normalized.includes(':')) {
    const groups = expandIpv6Groups(normalized);
    if (!groups) return true;
    const isUnspecified = groups.every((g) => g === 0);
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    const isLinkLocal = (groups[0]! & 0xffc0) === 0xfe80;
    const isAwsMetadataV6 =
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254;
    if (isUnspecified || isLoopback || isLinkLocal || isAwsMetadataV6) {
      return true;
    }
    const mappedIpv4 = extractMappedIpv4FromIpv6Groups(groups);
    if (mappedIpv4 && isForbiddenIpv4Address(mappedIpv4)) {
      return true;
    }
    return false;
  }
  if (CONTAINER_INTERNAL_SHORT_HOSTS.has(normalized)) {
    return true;
  }
  if (IPV4_PATTERN.test(normalized)) {
    return false;
  }
  // Reject bare single-label hostnames, malformed labels, or dot-segment traversal like ".."
  if (!VALID_MULTI_LABEL_DNS_PATTERN.test(normalized)) {
    return true;
  }
  return false;
}

export function normalizeOpenStackNoVncUpstreamUrl(raw: string): string {
  const normalized = normalizeOpenStackAuthUrl(raw);
  const parsed = new URL(normalized);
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
  if (!normalized) {
    throw new Error(`${fieldLabel} 不能为空`);
  }
  const pemBlockPattern =
    /-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----/g;
  const blocks = normalized.match(pemBlockPattern);
  if (!blocks || blocks.length === 0) {
    throw new Error(`${fieldLabel} 必须是完整的 X.509 PEM 证书（仅允许标准 BEGIN/END CERTIFICATE 块）`);
  }
  const strippedRemainder = normalized.replace(pemBlockPattern, '').trim();
  if (strippedRemainder.length > 0) {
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
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    throw new Error('容器宿主机 Registry 拉取地址（registryPullHost）格式无效，请填写合法的主机名或 IP:端口');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('容器宿主机 Registry 拉取地址仅支持主机名:端口或 HTTP(S) 地址');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    throw new Error('容器宿主机 Registry 拉取地址不能包含凭据、路径或查询参数');
  }
  if (isForbiddenRemoteEndpointHost(parsed.hostname)) {
    throw new Error('容器宿主机 Registry 拉取地址不能填写 localhost、127.0.0.1、::1、非法主机名或容器内部短名（如 registry:5000 / api:3001），请填写宿主机可达的域名或 IP:端口');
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
  const parsed = new URL(normalized);
  if (isForbiddenRemoteEndpointHost(parsed.hostname)) {
    throw new Error('容器宿主机引导回调地址不能填写 localhost、127.0.0.1、::1 或容器内部短名（如 api:3001 / registry:5000），请填写宿主机可达的平台访问地址');
  }
  return normalized;
}

const CONTAINER_REGISTRY_PROJECT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const SHELL_META_OR_CONTROL_PATTERN = /[\r\n\t\0;|&$`"'<>\\]/;

export function normalizeContainerRegistryUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('容器镜像仓库地址（containerRegistry.url）必须是字符串');
  }
  if (SHELL_META_OR_CONTROL_PATTERN.test(raw)) {
    throw new Error('容器镜像仓库地址包含非法控制字符或特殊字符');
  }
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error('容器镜像仓库地址不能为空且不能包含空白字符');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('容器镜像仓库地址必须是合法的 HTTP 或 HTTPS URL（如 https://harbor.example.internal）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('容器镜像仓库地址仅支持 http:// 或 https:// 协议');
  }
  if (parsed.username || parsed.password) {
    throw new Error('容器镜像仓库地址禁止内嵌用户名或密码，请使用独立的用户名/密码字段');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('容器镜像仓库地址不能包含查询参数或锚点');
  }
  if (isForbiddenRemoteEndpointHost(parsed.hostname)) {
    throw new Error(
      '容器镜像仓库地址禁止指向回环地址、链路本地/云元数据地址（169.254.169.254）或容器内部短名（如 localhost / 127.0.0.1 / registry）',
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function normalizeContainerRegistryProject(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('容器镜像仓库默认项目名（containerRegistry.project）必须是字符串');
  }
  if (SHELL_META_OR_CONTROL_PATTERN.test(raw)) {
    throw new Error('容器镜像仓库默认项目名包含非法字符');
  }
  const trimmed = raw.trim();
  if (!CONTAINER_REGISTRY_PROJECT_PATTERN.test(trimmed)) {
    throw new Error('容器镜像仓库默认项目名仅允许小写字母、数字和 ._-（1-63 位且以小写字母或数字开头）');
  }
  return trimmed;
}

export function sanitizeOpenStackContainerRegistryConfig(
  raw: unknown,
): OpenStackContainerRegistryConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('OpenStack providerConfig.containerRegistry 必须是对象');
  }
  const input = raw as Record<string, unknown>;
  const readOptStr = (key: string, maxLength = 256): string | undefined => {
    const val = input[key];
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val !== 'string') throw new Error(`containerRegistry.${key} 必须是字符串`);
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) throw new Error(`containerRegistry.${key} 超过最大长度限制`);
    return trimmed;
  };

  let type: OpenStackContainerRegistryType = 'harbor';
  if (input.type !== undefined && input.type !== null && input.type !== '') {
    if (input.type !== 'harbor' && input.type !== 'oci_registry') {
      throw new Error('containerRegistry.type 必须是 harbor 或 oci_registry');
    }
    type = input.type;
  }

  const rawUrl = readOptStr('url', 512);
  const rawPullHost = readOptStr('pullHost', 256);
  const rawProject = readOptStr('project', 64);
  const username = readOptStr('username', 128);
  const rawPassword =
    typeof input.password === 'string' && input.password !== '' && input.password !== '********'
      ? input.password
      : undefined;
  if (input.password !== undefined && input.password !== null && typeof input.password !== 'string') {
    throw new Error('containerRegistry.password 必须是字符串');
  }
  if (rawPassword && (rawPassword.length > 256 || /[\r\n\0]/.test(rawPassword))) {
    throw new Error('containerRegistry.password 长度超限或包含非法换行符');
  }
  // Harbor robot accounts legitimately use `$` and `+` (e.g. `robot$cyber-range+platform`).
  if (username && /[\r\n\t\0\s;|&`"'<>\\]/.test(username)) {
    throw new Error('containerRegistry.username 包含非法控制字符或特殊字符');
  }

  const rawCaCertPem = readOptStr('caCertPem', 32_768);
  const caCertPem = rawCaCertPem
    ? validateStrictCertificatePemChain(rawCaCertPem, 'containerRegistry.caCertPem')
    : undefined;

  let insecureSkipVerify: boolean | undefined;
  if (input.insecureSkipVerify !== undefined) {
    if (typeof input.insecureSkipVerify !== 'boolean') {
      throw new Error('containerRegistry.insecureSkipVerify 必须是布尔值');
    }
    insecureSkipVerify = input.insecureSkipVerify;
  }

  // If no URL is provided, treat empty registry config as cleared/absent.
  if (!rawUrl) {
    if (rawPullHost || rawProject || username || rawPassword || caCertPem) {
      throw new Error('配置容器镜像仓库时必须填写仓库地址（containerRegistry.url）');
    }
    return undefined;
  }

  const url = normalizeContainerRegistryUrl(rawUrl);
  if (rawPullHost && SHELL_META_OR_CONTROL_PATTERN.test(rawPullHost)) {
    throw new Error('容器镜像仓库宿主机拉取地址（containerRegistry.pullHost）包含非法字符');
  }
  const pullHost = rawPullHost ? normalizeContainerHostRegistryPullHost(rawPullHost) : undefined;
  const project = rawProject
    ? normalizeContainerRegistryProject(rawProject)
    : type === 'harbor'
      ? 'cyber-range'
      : undefined;

  return {
    type,
    url,
    ...(pullHost ? { pullHost } : {}),
    ...(project ? { project } : {}),
    ...(username ? { username } : {}),
    ...(rawPassword ? { password: rawPassword } : {}),
    ...(caCertPem ? { caCertPem } : {}),
    insecureSkipVerify: insecureSkipVerify ?? false,
  };
}

export function maskOpenStackProviderConfigForView(
  providerConfig: OpenStackProviderConfig | null | undefined,
): OpenStackProviderConfig | null {
  if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) {
    return null;
  }
  if (!providerConfig.containerRegistry) {
    return { ...providerConfig };
  }
  const {
    password: rawPassword,
    encryptedPassword,
    hasPassword: _ignored,
    ...publicRegistry
  } = providerConfig.containerRegistry;
  return {
    ...providerConfig,
    containerRegistry: {
      ...publicRegistry,
      hasPassword: Boolean(encryptedPassword || rawPassword),
    },
  };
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

function sanitizeOpenStackContainerHostPoolConfig(raw: unknown): OpenStackContainerHostPoolConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('OpenStack providerConfig.containerHostPool 必须是对象');
  }
  const input = raw as Record<string, unknown>;
  const readOptStr = (key: string, maxLength = 256): string | undefined => {
    const val = input[key];
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val !== 'string') throw new Error(`containerHostPool.${key} 必须是字符串`);
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) throw new Error(`containerHostPool.${key} 超过最大长度限制`);
    return trimmed;
  };

  const managementNetworkId = readOptStr('managementNetworkId', 128);
  if (managementNetworkId && !isOpenStackIdentifier(managementNetworkId)) {
    throw new Error('containerHostPool.managementNetworkId 必须是有效的 OpenStack UUID');
  }
  const managementSubnetId = readOptStr('managementSubnetId', 128);
  if (managementSubnetId && !isOpenStackIdentifier(managementSubnetId)) {
    throw new Error('containerHostPool.managementSubnetId 必须是有效的 OpenStack UUID');
  }
  const managementSubnetCidr = readOptStr('managementSubnetCidr', 64);
  if (managementSubnetCidr && !IPV4_CIDR_PATTERN.test(managementSubnetCidr)) {
    throw new Error('containerHostPool.managementSubnetCidr 必须是有效的 IPv4 CIDR（如 10.90.0.0/24）');
  }
  const managementSecurityGroupId = readOptStr('managementSecurityGroupId', 128);
  if (managementSecurityGroupId && !isOpenStackIdentifier(managementSecurityGroupId)) {
    throw new Error('containerHostPool.managementSecurityGroupId 必须是有效的 OpenStack UUID');
  }
  const goldenImageId = readOptStr('goldenImageId', 128);
  if (goldenImageId && !isOpenStackIdentifier(goldenImageId)) {
    throw new Error('containerHostPool.goldenImageId 必须是有效的 OpenStack UUID');
  }
  const flavorName = readOptStr('flavorName', 128);
  const availabilityZone = readOptStr('availabilityZone', 128);

  let externalPlatformMode: boolean | undefined;
  if (input.externalPlatformMode !== undefined) {
    if (typeof input.externalPlatformMode !== 'boolean') {
      throw new Error('containerHostPool.externalPlatformMode 必须是布尔值');
    }
    externalPlatformMode = input.externalPlatformMode;
  }

  let platformSourceCidrs: string[] | undefined;
  if (input.platformSourceCidrs !== undefined) {
    if (!Array.isArray(input.platformSourceCidrs) || input.platformSourceCidrs.length > 32) {
      throw new Error('containerHostPool.platformSourceCidrs 必须是最多 32 项的 CIDR 数组');
    }
    const cleaned: string[] = [];
    for (const entry of input.platformSourceCidrs) {
      if (typeof entry !== 'string') {
        throw new Error('containerHostPool.platformSourceCidrs 包含无效条目');
      }
      const trimmed = entry.trim();
      if (!trimmed) continue;
      if (!isValidCidr(trimmed)) {
        throw new Error(`containerHostPool.platformSourceCidrs 包含无效的 CIDR：${trimmed}`);
      }
      if (isWildcardCidr(trimmed)) {
        throw new Error('容器宿主机平台出口源 IP 白名单（platformSourceCidrs）严禁填写 0.0.0.0/0、::/0 或任何 /0 通配网段，请填写精确的平台出口 CIDR（如 x.x.x.x/32）');
      }
      cleaned.push(trimmed);
    }
    if (cleaned.length > 0) {
      platformSourceCidrs = [...new Set(cleaned)];
    }
  }

  let controlPlaneCidrs: string[] | undefined;
  if (input.controlPlaneCidrs !== undefined) {
    if (!Array.isArray(input.controlPlaneCidrs) || input.controlPlaneCidrs.length > 32) {
      throw new Error('containerHostPool.controlPlaneCidrs 必须是最多 32 项的 CIDR 数组');
    }
    const cleaned: string[] = [];
    for (const entry of input.controlPlaneCidrs) {
      if (typeof entry !== 'string') {
        throw new Error('containerHostPool.controlPlaneCidrs 包含无效条目');
      }
      const trimmed = entry.trim();
      if (!trimmed) continue;
      if (!isValidCidr(trimmed)) {
        throw new Error(`containerHostPool.controlPlaneCidrs 包含无效的 CIDR：${trimmed}`);
      }
      if (isWildcardCidr(trimmed)) {
        throw new Error('容器宿主机控制面网段（controlPlaneCidrs）严禁填写 0.0.0.0/0、::/0 或任何 /0 通配网段');
      }
      cleaned.push(trimmed);
    }
    if (cleaned.length > 0) {
      controlPlaneCidrs = [...new Set(cleaned)];
    }
  }

  const bootstrapEndpointUrlRaw = readOptStr('bootstrapEndpointUrl', 512);
  const bootstrapEndpointUrl = bootstrapEndpointUrlRaw
    ? normalizeContainerHostBootstrapEndpointUrl(bootstrapEndpointUrlRaw)
    : undefined;

  const registryPullHostRaw = readOptStr('registryPullHost', 256);
  const registryPullHost = registryPullHostRaw
    ? normalizeContainerHostRegistryPullHost(registryPullHostRaw)
    : undefined;

  const rawRegistryCaCertPem = readOptStr('registryCaCertPem', 32_768);
  const registryCaCertPem = rawRegistryCaCertPem
    ? validateStrictCertificatePemChain(rawRegistryCaCertPem, 'containerHostPool.registryCaCertPem')
    : undefined;

  const sanitized: OpenStackContainerHostPoolConfig = {
    ...(managementNetworkId ? { managementNetworkId } : {}),
    ...(managementSubnetId ? { managementSubnetId } : {}),
    ...(managementSubnetCidr ? { managementSubnetCidr } : {}),
    ...(managementSecurityGroupId ? { managementSecurityGroupId } : {}),
    ...(goldenImageId ? { goldenImageId } : {}),
    ...(flavorName ? { flavorName } : {}),
    ...(availabilityZone ? { availabilityZone } : {}),
    ...(externalPlatformMode !== undefined ? { externalPlatformMode } : {}),
    ...(platformSourceCidrs ? { platformSourceCidrs } : {}),
    ...(controlPlaneCidrs ? { controlPlaneCidrs } : {}),
    ...(bootstrapEndpointUrl ? { bootstrapEndpointUrl } : {}),
    ...(registryPullHost ? { registryPullHost } : {}),
    ...(registryCaCertPem ? { registryCaCertPem } : {}),
  };

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function isOpenStackUuidV4(value: unknown): value is string {
  return typeof value === 'string' && OPENSTACK_UUID_V4_PATTERN.test(value.trim());
}

/**
 * Validates standard OpenStack resource identifiers: canonical UUIDv4 (Nova/Neutron/Glance/Cinder)
 * or 32-character hex UUIDs (commonly issued by Keystone v3 for projects/users/domains).
 */
export function isOpenStackIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return OPENSTACK_UUID_V4_PATTERN.test(trimmed) || OPENSTACK_HEX_ID_PATTERN.test(trimmed);
}

export function isOpenStackRegionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && OPENSTACK_REGION_PATTERN.test(value);
}

export function isOpenStackZoneId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && OPENSTACK_ZONE_PATTERN.test(value);
}

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  'fd00:ec2::254',
]);

export function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return METADATA_HOSTS.has(normalized);
}

export function normalizeOpenStackAuthUrl(authUrl: string): string {
  if (typeof authUrl !== 'string' || !authUrl.trim()) {
    throw new Error('OpenStack authUrl is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(authUrl.trim());
  } catch {
    throw new Error('OpenStack authUrl must be a valid HTTP or HTTPS URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OpenStack authUrl must use http or https protocol');
  }
  if (parsed.username || parsed.password) {
    throw new Error('OpenStack authUrl must not embed credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('OpenStack authUrl must not contain query parameters or fragments');
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new Error('OpenStack authUrl must not target cloud metadata endpoints');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function normalizeOpenStackKeystoneV3Url(authUrl: string): string {
  const normalized = normalizeOpenStackAuthUrl(authUrl);
  if (/\/v3(?:\/.*)?$/.test(normalized)) {
    return normalized;
  }
  return `${normalized}/v3`;
}

export function buildOpenStackAccountUid(authUrl: string, projectId: string): string {
  const normalizedUrl = normalizeOpenStackKeystoneV3Url(authUrl);
  const trimmedProjectId = typeof projectId === 'string' ? projectId.trim().toLowerCase() : '';
  if (!trimmedProjectId || /\s/.test(trimmedProjectId) || trimmedProjectId.length > 128) {
    throw new Error('OpenStack projectId is required to build accountUid');
  }
  const urlHash = createHash('sha256').update(normalizedUrl).digest('hex').slice(0, 8);
  return `${urlHash}:${trimmedProjectId}`;
}

export function rewriteNoVncConsoleUrl(consoleUrl: string, novncPublicBaseUrl?: string): string {
  let target: URL;
  try {
    target = new URL(consoleUrl.trim());
  } catch {
    throw new Error('OpenStack noVNC console URL is invalid');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('OpenStack noVNC console URL must use http or https protocol');
  }
  if (target.username || target.password) {
    throw new Error('OpenStack noVNC console URL must not embed credentials');
  }
  if (!novncPublicBaseUrl?.trim()) {
    return target.toString();
  }
  const publicBase = new URL(normalizeOpenStackAuthUrl(novncPublicBaseUrl));
  const basePath = publicBase.pathname.replace(/\/+$/, '');
  const rewrittenPath =
    basePath && !target.pathname.startsWith(`${basePath}/`) && target.pathname !== basePath
      ? `${basePath}${target.pathname.startsWith('/') ? '' : '/'}${target.pathname}`
      : target.pathname;
  const rewritten = new URL(publicBase.origin);
  rewritten.pathname = rewrittenPath;
  rewritten.search = target.search;
  rewritten.hash = target.hash;

  // When novncPublicBaseUrl mounts nova-novncproxy under a subpath (e.g. /vnc-proxy),
  // noVNC's client JS connects WebSockets to `wss://<host>/<path>` where `path` defaults to
  // `websockify` or comes from the `?path=` query param (e.g. `?token=...` in OpenStack 2025.2).
  // Prefix `path` with the subpath so the WebSocket upgrade hits Caddy's subpath route instead of `/`.
  const subpathPrefix = basePath.replace(/^\/+|\/+$/g, '');
  if (subpathPrefix) {
    if (rewritten.searchParams.has('path')) {
      const rawWsPath = rewritten.searchParams.get('path') ?? '';
      const trimmedWsPath = rawWsPath.replace(/^\/+/, '');
      if (trimmedWsPath !== subpathPrefix && !trimmedWsPath.startsWith(`${subpathPrefix}/`)) {
        rewritten.searchParams.set('path', `${subpathPrefix}/${trimmedWsPath}`);
      }
    } else if (rewritten.searchParams.has('token')) {
      const token = rewritten.searchParams.get('token') ?? '';
      const wsTarget = token
        ? `${subpathPrefix}/websockify?token=${encodeURIComponent(token)}`
        : `${subpathPrefix}/websockify`;
      rewritten.searchParams.set('path', wsTarget);
    }
  }

  return rewritten.toString();
}

export function normalizePlatformIngressHost(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('OpenStack providerConfig.platformIngressHost 必须是字符串');
  }
  if (/[\r\n]/.test(raw)) {
    throw new Error('平台统一入口主机名（platformIngressHost）不能包含换行符');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('平台统一入口主机名（platformIngressHost）不能为空');
  }
  if (trimmed.length > 253) {
    throw new Error('平台统一入口主机名（platformIngressHost）长度不能超过 253 字符');
  }
  if (/\s/.test(trimmed) || trimmed.includes('://') || /[/?#@:]/.test(trimmed)) {
    throw new Error('平台统一入口主机名（platformIngressHost）仅支持纯域名或 IPv4（如 39.107.114.93、range.school.edu、localhost），禁止包含协议、路径、端口或空白字符');
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === 'localhost' || IPV4_PATTERN.test(lowered)) {
    return lowered;
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(lowered)) {
    throw new Error('平台统一入口主机名（platformIngressHost）格式无效，请填写合法域名或 IPv4 地址');
  }
  return lowered;
}

export function sanitizeOpenStackProviderConfig(raw: unknown): OpenStackProviderConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('OpenStack providerConfig must be an object');
  }
  const input = raw as Record<string, unknown>;
  const authUrl = normalizeOpenStackAuthUrl(String(input.authUrl ?? ''));
  const authType = input.authType;
  if (authType !== 'application_credential' && authType !== 'password') {
    throw new Error('OpenStack authType must be application_credential or password');
  }

  const readOptionalString = (key: string, maxLength = 256): string | undefined => {
    const val = input[key];
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val !== 'string') throw new Error(`OpenStack providerConfig.${key} must be a string`);
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) throw new Error(`OpenStack providerConfig.${key} exceeds maximum length`);
    return trimmed;
  };

  const projectId = readOptionalString('projectId', 128);
  if (projectId && !isOpenStackIdentifier(projectId)) {
    throw new Error('OpenStack providerConfig.projectId must be a valid UUID or 32-char hex identifier');
  }
  const projectName = readOptionalString('projectName', 128);
  const userDomainName = readOptionalString('userDomainName', 128);
  const projectDomainName = readOptionalString('projectDomainName', 128);
  const externalNetworkId = readOptionalString('externalNetworkId', 128);
  if (externalNetworkId && !isOpenStackIdentifier(externalNetworkId)) {
    throw new Error('OpenStack providerConfig.externalNetworkId must be a valid OpenStack UUID');
  }
  const externalNetworkName = readOptionalString('externalNetworkName', 128);

  if (authType === 'password' && !projectId && !projectName) {
    throw new Error('OpenStack password authentication requires projectId or projectName');
  }

  let insecure: boolean | undefined;
  if (input.insecure !== undefined) {
    if (typeof input.insecure !== 'boolean') {
      throw new Error('OpenStack providerConfig.insecure must be a boolean');
    }
    insecure = input.insecure;
  }

  const caCert = readOptionalString('caCert', 32_768);
  if (caCert && !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(caCert)) {
    throw new Error('OpenStack providerConfig.caCert must be a valid PEM certificate');
  }

  const novncPublicBaseUrlRaw = readOptionalString('novncPublicBaseUrl', 512);
  let novncPublicBaseUrl: string | undefined;
  if (novncPublicBaseUrlRaw) {
    novncPublicBaseUrl = normalizeOpenStackAuthUrl(novncPublicBaseUrlRaw);
  }

  const novncUpstreamUrlRaw = readOptionalString('novncUpstreamUrl', 512);
  let novncUpstreamUrl: string | undefined;
  if (novncUpstreamUrlRaw) {
    novncUpstreamUrl = normalizeOpenStackNoVncUpstreamUrl(novncUpstreamUrlRaw);
  }

  const swiftPublicBaseUrlRaw = readOptionalString('swiftPublicBaseUrl', 512);
  let swiftPublicBaseUrl: string | undefined;
  if (swiftPublicBaseUrlRaw) {
    swiftPublicBaseUrl = normalizeOpenStackAuthUrl(swiftPublicBaseUrlRaw);
  }

  let swiftBrowserDirect: boolean | undefined;
  if (input.swiftBrowserDirect !== undefined) {
    if (typeof input.swiftBrowserDirect !== 'boolean') {
      throw new Error('OpenStack providerConfig.swiftBrowserDirect must be a boolean');
    }
    swiftBrowserDirect = input.swiftBrowserDirect;
  }

  const containerHostPool = sanitizeOpenStackContainerHostPoolConfig(input.containerHostPool);
  const containerRegistry = sanitizeOpenStackContainerRegistryConfig(input.containerRegistry);

  let dnsNameservers: string[] | undefined;
  if (input.dnsNameservers !== undefined) {
    if (!Array.isArray(input.dnsNameservers) || input.dnsNameservers.length > 8) {
      throw new Error('OpenStack providerConfig.dnsNameservers must be an array of up to 8 IPv4 addresses');
    }
    dnsNameservers = input.dnsNameservers.map((entry) => {
      if (typeof entry !== 'string' || !IPV4_PATTERN.test(entry.trim())) {
        throw new Error('OpenStack providerConfig.dnsNameservers contains an invalid IPv4 address');
      }
      return entry.trim();
    });
  }

  let bootFromVolume: boolean | undefined;
  if (input.bootFromVolume !== undefined) {
    if (typeof input.bootFromVolume !== 'boolean') {
      throw new Error('OpenStack providerConfig.bootFromVolume must be a boolean');
    }
    bootFromVolume = input.bootFromVolume;
  }

  let endpointInterface: OpenStackEndpointInterface | undefined;
  if (input.endpointInterface !== undefined) {
    if (input.endpointInterface !== 'public' && input.endpointInterface !== 'internal') {
      throw new Error('OpenStack providerConfig.endpointInterface must be public or internal');
    }
    endpointInterface = input.endpointInterface;
  }

  let powerStopMode: 'os-stop' | 'shelve' | undefined;
  if (input.powerStopMode !== undefined) {
    if (input.powerStopMode !== 'os-stop' && input.powerStopMode !== 'shelve') {
      throw new Error('OpenStack providerConfig.powerStopMode must be os-stop or shelve');
    }
    powerStopMode = input.powerStopMode;
  }

  let endpointOverrides: OpenStackEndpointOverrides | undefined;
  if (input.endpointOverrides !== undefined) {
    if (!input.endpointOverrides || typeof input.endpointOverrides !== 'object' || Array.isArray(input.endpointOverrides)) {
      throw new Error('OpenStack providerConfig.endpointOverrides must be an object');
    }
    const allowedKeys = new Set<OpenStackEndpointOverrideKey>([
      'identity',
      'compute',
      'network',
      'image',
      'volumev3',
      'objectStore',
    ]);
    const sanitizedOverrides: OpenStackEndpointOverrides = {};
    const authIsHttps = authUrl.startsWith('https://');
    for (const [key, rawUrl] of Object.entries(input.endpointOverrides as Record<string, unknown>)) {
      if (!allowedKeys.has(key as OpenStackEndpointOverrideKey)) {
        throw new Error(`OpenStack providerConfig.endpointOverrides contains unsupported service key '${key}'`);
      }
      if (rawUrl === undefined || rawUrl === null || rawUrl === '') continue;
      if (typeof rawUrl !== 'string') {
        throw new Error(`OpenStack providerConfig.endpointOverrides.${key} must be a URL string`);
      }
      const normalizedOverride = normalizeOpenStackAuthUrl(rawUrl);
      if (authIsHttps && endpointInterface !== 'internal' && !normalizedOverride.startsWith('https://')) {
        throw new Error(
          `OpenStack providerConfig.endpointOverrides.${key} cannot downgrade an HTTPS authUrl to plaintext HTTP without endpointInterface='internal'`,
        );
      }
      sanitizedOverrides[key as OpenStackEndpointOverrideKey] = normalizedOverride;
    }
    if (Object.keys(sanitizedOverrides).length > 0) {
      endpointOverrides = sanitizedOverrides;
    }
  }

  let targetAccessMode: OpenStackTargetAccessMode | undefined;
  if (input.targetAccessMode !== undefined && input.targetAccessMode !== null && input.targetAccessMode !== '') {
    if (input.targetAccessMode !== 'direct_fip' && input.targetAccessMode !== 'platform_port_mapping') {
      throw new Error('OpenStack providerConfig.targetAccessMode 必须是 direct_fip 或 platform_port_mapping');
    }
    targetAccessMode = input.targetAccessMode;
  }

  let platformIngressHost: string | undefined;
  if (input.platformIngressHost !== undefined && input.platformIngressHost !== null && input.platformIngressHost !== '') {
    if (typeof input.platformIngressHost !== 'string') {
      throw new Error('OpenStack providerConfig.platformIngressHost 必须是字符串');
    }
    if (/[\r\n]/.test(input.platformIngressHost)) {
      throw new Error('平台统一入口主机名（platformIngressHost）不能包含换行符');
    }
    if (input.platformIngressHost.trim()) {
      platformIngressHost = normalizePlatformIngressHost(input.platformIngressHost);
    }
  }

  return {
    authUrl,
    authType,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(userDomainName ? { userDomainName } : {}),
    ...(projectDomainName ? { projectDomainName } : {}),
    ...(externalNetworkId ? { externalNetworkId } : {}),
    ...(externalNetworkName ? { externalNetworkName } : {}),
    ...(insecure !== undefined ? { insecure } : {}),
    ...(caCert ? { caCert } : {}),
    ...(novncPublicBaseUrl ? { novncPublicBaseUrl } : {}),
    ...(novncUpstreamUrl ? { novncUpstreamUrl } : {}),
    ...(swiftPublicBaseUrl ? { swiftPublicBaseUrl } : {}),
    ...(swiftBrowserDirect !== undefined ? { swiftBrowserDirect } : {}),
    ...(containerHostPool ? { containerHostPool } : {}),
    ...(containerRegistry ? { containerRegistry } : {}),
    ...(dnsNameservers !== undefined ? { dnsNameservers } : {}),
    ...(bootFromVolume !== undefined ? { bootFromVolume } : {}),
    ...(endpointInterface ? { endpointInterface } : {}),
    ...(powerStopMode ? { powerStopMode } : {}),
    ...(endpointOverrides ? { endpointOverrides } : {}),
    ...(targetAccessMode ? { targetAccessMode } : {}),
    ...(platformIngressHost ? { platformIngressHost } : {}),
  };
}
