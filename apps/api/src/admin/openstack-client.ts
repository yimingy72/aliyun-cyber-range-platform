import { retryReadOnlyCloudRequest } from '../provisioning/provision-perf.utils';
import {
  appendOpenStackQuery as appendQuery, clearOpenStackTokenCache, dispatchOpenStackHttp,
  ensureVersionedBaseUrl, hashOpenStackKey as hashShort, nodeTlsRequest,
  OPENSTACK_MAX_PAGINATION_PAGES as MAX_PAGINATION_PAGES,
  OPENSTACK_RETRYABLE_HTTP_STATUSES as RETRYABLE_HTTP_STATUSES,
  OPENSTACK_SAFE_ERROR_CODE_PATTERN as SAFE_ERROR_CODE_PATTERN,
  OPENSTACK_TOKEN_REFRESH_LEAD_MS as TOKEN_REFRESH_LEAD_MS,
  openStackInFlightAuth as inFlightAuth, openStackTokenCache as tokenCache,
  OpenStackRequestError, paginateOpenStackLinks, readSafeOpenStackRequestId as readSafeRequestId,
  sanitizeOpenStackErrorSnippet as sanitizeErrorSnippet, validateOpenStackEndpointUrl,
} from './openstack-transport';
import {
  buildOpenStackAccountUid, isOpenStackIdentifier, normalizeOpenStackAuthUrl,
  normalizeOpenStackKeystoneV3Url, rewriteNoVncConsoleUrl, sortOpenStackFlavors,
  type OpenStackAuthSession, type OpenStackAvailabilityZone, type OpenStackCatalogEndpoint,
  type OpenStackCatalogService, type OpenStackClientConfig, type OpenStackComputeLimits,
  type OpenStackCreateImageInput, type OpenStackCreateImageResult,
  type OpenStackCredentialValidationResult, type OpenStackDeleteOptions, type OpenStackFlavor,
  type OpenStackFloatingIp, type OpenStackImage, type OpenStackNetwork,
  type OpenStackNetworkQuotaDetails, type OpenStackNoVncConsole, type OpenStackPort,
  type OpenStackPortForwarding, type OpenStackQuotaUsage, type OpenStackRegion,
  type OpenStackRouter, type OpenStackSecurityGroup, type OpenStackServer,
  type OpenStackServerAction, type OpenStackServerActionOptions, type OpenStackServerAddress,
  type OpenStackServiceType, type OpenStackSnapshot, type OpenStackSubnet,
  type OpenStackUploadStreamData, type OpenStackVolume, type OpenStackVolumeAttachment,
  type OpenStackVolumeLimits,
} from './openstack-types';

export * from './openstack-types';
export { clearOpenStackTokenCache, nodeTlsRequest, OpenStackRequestError };

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;

const SERVICE_TYPE_ALIASES: Record<OpenStackServiceType, readonly string[]> = {
  identity: ['identity'],
  compute: ['compute'],
  network: ['network'],
  image: ['image'],
  volumev3: ['volumev3', 'block-storage', 'volumev2', 'volume'],
};

type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

type LowLevelRequestOptions = {
  method: HttpMethod;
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

// ==================== JSON Decoding Helpers ====================

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const readStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const readNullStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const readNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const readBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const readProjectId = (raw: Record<string, unknown>): string | undefined =>
  readStr(raw.project_id) ?? readStr(raw.tenant_id);
const readStrArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : [];

function readStrMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  if (!rec) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string') result[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') result[k] = String(v);
  }
  return result;
}

function mapRecords<T>(rawList: unknown, mapper: (rec: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(rawList)) return [];
  const out: T[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const mapped = mapper(rec);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

function parseServer(raw: Record<string, unknown>): OpenStackServer {
  const addresses: Record<string, OpenStackServerAddress[]> = {};
  for (const [netName, entries] of Object.entries(asRecord(raw.addresses) ?? {})) {
    if (!Array.isArray(entries)) continue;
    addresses[netName] = mapRecords(entries, (e) =>
      typeof e.addr === 'string'
        ? {
            addr: e.addr, version: typeof e.version === 'number' ? e.version : 4,
            ...(typeof e['OS-EXT-IPS:type'] === 'string' ? { type: e['OS-EXT-IPS:type'] } : {}),
            ...(typeof e['OS-EXT-IPS-MAC:mac_addr'] === 'string' ? { macAddr: e['OS-EXT-IPS-MAC:mac_addr'] } : {}),
          }
        : null,
    );
  }
  const flavorRaw = asRecord(raw.flavor);
  const imageRaw = asRecord(raw.image);
  const faultRaw = asRecord(raw.fault);

  return {
    id: String(raw.id ?? ''), name: String(raw.name ?? ''), status: String(raw.status ?? ''),
    vmState: readNullStr(raw['OS-EXT-STS:vm_state']), taskState: readNullStr(raw['OS-EXT-STS:task_state']),
    powerState: readNum(raw['OS-EXT-STS:power_state']), availabilityZone: readNullStr(raw['OS-EXT-AZ:availability_zone']),
    hostId: readStr(raw.hostId) ?? null,
    ...(flavorRaw ? { flavor: { id: readStr(flavorRaw.id), originalName: readStr(flavorRaw.original_name), vcpus: readNum(flavorRaw.vcpus), ram: readNum(flavorRaw.ram), disk: readNum(flavorRaw.disk) } } : {}),
    imageId: imageRaw ? (readStr(imageRaw.id) ?? null) : (readStr(raw.image) ?? null),
    addresses, metadata: readStrMap(raw.metadata), created: readStr(raw.created), updated: readStr(raw.updated),
    ...(faultRaw ? { fault: { code: readNum(faultRaw.code), message: readStr(faultRaw.message), details: readStr(faultRaw.details) } } : {}),
  };
}

const parseNetwork = (raw: Record<string, unknown>): OpenStackNetwork => ({
  id: String(raw.id ?? ''), name: String(raw.name ?? ''), description: readStr(raw.description),
  status: readStr(raw.status), adminStateUp: readBool(raw.admin_state_up), shared: readBool(raw.shared),
  external: readBool(raw['router:external']), projectId: readProjectId(raw),
  subnets: readStrArray(raw.subnets), tags: readStrArray(raw.tags),
  availabilityZones: Array.isArray(raw.availability_zones) ? readStrArray(raw.availability_zones) : undefined,
});

const parseSubnet = (raw: Record<string, unknown>): OpenStackSubnet => ({
  id: String(raw.id ?? ''), name: String(raw.name ?? ''), description: readStr(raw.description),
  networkId: String(raw.network_id ?? ''), cidr: String(raw.cidr ?? ''), ipVersion: readNum(raw.ip_version) ?? 4,
  gatewayIp: readNullStr(raw.gateway_ip), enableDhcp: readBool(raw.enable_dhcp),
  dnsNameservers: readStrArray(raw.dns_nameservers), projectId: readProjectId(raw), tags: readStrArray(raw.tags),
});

const parsePort = (raw: Record<string, unknown>): OpenStackPort => ({
  id: String(raw.id ?? ''), name: String(raw.name ?? ''), description: readStr(raw.description),
  networkId: String(raw.network_id ?? ''), status: readStr(raw.status), deviceId: readStr(raw.device_id),
  deviceOwner: readStr(raw.device_owner), macAddress: readStr(raw.mac_address),
  fixedIps: mapRecords(raw.fixed_ips, (e) => ({ subnetId: String(e.subnet_id ?? ''), ipAddress: String(e.ip_address ?? '') })),
  securityGroups: readStrArray(raw.security_groups), projectId: readProjectId(raw), tags: readStrArray(raw.tags),
});

function parseRouter(raw: Record<string, unknown>): OpenStackRouter {
  const extRaw = asRecord(raw.external_gateway_info);
  return {
    id: String(raw.id ?? ''), name: String(raw.name ?? ''), description: readStr(raw.description),
    status: readStr(raw.status), adminStateUp: readBool(raw.admin_state_up),
    externalGatewayInfo: extRaw
      ? {
          networkId: String(extRaw.network_id ?? ''), enableSnat: readBool(extRaw.enable_snat),
          externalFixedIps: Array.isArray(extRaw.external_fixed_ips)
            ? mapRecords(extRaw.external_fixed_ips, (item) => ({ subnetId: readStr(item.subnet_id), ipAddress: readStr(item.ip_address) }))
            : undefined,
        }
      : null,
    projectId: readProjectId(raw), tags: readStrArray(raw.tags),
  };
}

const parseFloatingIp = (raw: Record<string, unknown>): OpenStackFloatingIp => ({
  id: String(raw.id ?? ''), floatingIpAddress: String(raw.floating_ip_address ?? ''),
  fixedIpAddress: readNullStr(raw.fixed_ip_address), floatingNetworkId: String(raw.floating_network_id ?? ''),
  routerId: readNullStr(raw.router_id), portId: readNullStr(raw.port_id),
  status: readStr(raw.status), description: readStr(raw.description), projectId: readProjectId(raw), tags: readStrArray(raw.tags),
});

const parsePortForwarding = (raw: Record<string, unknown>): OpenStackPortForwarding => ({
  id: String(raw.id ?? ''), protocol: String(raw.protocol ?? ''),
  internalIpAddress: String(raw.internal_ip_address ?? ''), internalPort: Number(raw.internal_port ?? 0),
  internalPortId: String(raw.internal_port_id ?? ''), externalPort: Number(raw.external_port ?? 0),
  description: readStr(raw.description),
});

const parseSecurityGroup = (raw: Record<string, unknown>): OpenStackSecurityGroup => ({
  id: String(raw.id ?? ''), name: String(raw.name ?? ''), description: readStr(raw.description),
  projectId: readProjectId(raw), securityGroupRules: mapRecords(raw.security_group_rules, (r) => r), tags: readStrArray(raw.tags),
});

const KNOWN_IMAGE_KEYS = new Set([
  'id', 'name', 'status', 'visibility', 'disk_format', 'container_format', 'min_disk', 'min_ram',
  'size', 'virtual_size', 'checksum', 'os_type', 'os_distro', 'architecture', 'hw_firmware_type',
  'owner', 'protected', 'tags', 'created_at', 'updated_at', 'self', 'file', 'schema',
]);

function parseImage(raw: Record<string, unknown>): OpenStackImage {
  const properties: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!KNOWN_IMAGE_KEYS.has(k)) properties[k] = v;
  return {
    id: String(raw.id ?? ''), name: String(raw.name ?? ''), status: String(raw.status ?? ''),
    visibility: readStr(raw.visibility), diskFormat: readNullStr(raw.disk_format), containerFormat: readNullStr(raw.container_format),
    minDisk: readNum(raw.min_disk), minRam: readNum(raw.min_ram),
    size: typeof raw.size === 'number' ? raw.size : null, virtualSize: typeof raw.virtual_size === 'number' ? raw.virtual_size : null,
    checksum: readNullStr(raw.checksum), osType: readNullStr(raw.os_type), osDistro: readNullStr(raw.os_distro),
    architecture: readNullStr(raw.architecture), hwFirmwareType: readNullStr(raw.hw_firmware_type),
    owner: readNullStr(raw.owner), protected: readBool(raw.protected), tags: readStrArray(raw.tags),
    createdAt: readStr(raw.created_at), updatedAt: readStr(raw.updated_at), properties,
  };
}

function parseVolume(raw: Record<string, unknown>): OpenStackVolume {
  const bootableRaw = raw.bootable;
  const bootable = typeof bootableRaw === 'boolean' ? bootableRaw : typeof bootableRaw === 'string' ? bootableRaw.toLowerCase() === 'true' : undefined;
  return {
    id: String(raw.id ?? ''), name: readNullStr(raw.name), status: String(raw.status ?? ''), size: readNum(raw.size) ?? 0,
    volumeType: readNullStr(raw.volume_type), availabilityZone: readNullStr(raw.availability_zone),
    bootable, encrypted: readBool(raw.encrypted), snapshotId: readNullStr(raw.snapshot_id),
    attachments: mapRecords(raw.attachments, (item) => ({
      id: readStr(item.attachment_id) ?? readStr(item.id), serverId: readStr(item.server_id),
      device: readStr(item.device), volumeId: readStr(item.volume_id),
    })),
    metadata: readStrMap(raw.metadata), createdAt: readStr(raw.created_at), updatedAt: readStr(raw.updated_at),
  };
}

const parseSnapshot = (raw: Record<string, unknown>): OpenStackSnapshot => ({
  id: String(raw.id ?? ''), name: readNullStr(raw.name), status: String(raw.status ?? ''),
  volumeId: String(raw.volume_id ?? ''), size: readNum(raw.size) ?? 0,
  description: readNullStr(raw.description), metadata: readStrMap(raw.metadata),
  createdAt: readStr(raw.created_at), updatedAt: readStr(raw.updated_at),
});

const parseFlavor = (item: Record<string, unknown>): OpenStackFlavor => ({
  id: String(item.id), name: String(item.name ?? item.id),
  vcpus: readNum(item.vcpus) ?? 0, ram: readNum(item.ram) ?? 0, disk: readNum(item.disk) ?? 0,
  swap: typeof item.swap === 'number' || typeof item.swap === 'string' ? item.swap : undefined,
  ephemeral: readNum(item['OS-FLV-EXT-DATA:ephemeral']),
  isPublic: readBool(item['os-flavor-access:is_public']), disabled: readBool(item['OS-FLV-DISABLED:disabled']),
  ...(asRecord(item.extra_specs) ? { extraSpecs: readStrMap(item.extra_specs) } : {}),
});

// ==================== OpenStackClient ====================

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
      throw this.clientError(400, 'INVALID_AUTH_TYPE', 'OpenStack authType must be application_credential or password', 'identity', 'init');
    }
    if (!config.accessKeyId?.trim() || !config.accessKeySecret) {
      throw this.clientError(400, 'MISSING_CREDENTIALS', 'OpenStack accessKeyId and accessKeySecret are required', 'identity', 'init');
    }
    if (config.authType === 'password' && !config.projectId?.trim() && !config.projectName?.trim()) {
      throw this.clientError(400, 'MISSING_PROJECT_SCOPE', 'OpenStack password authentication requires projectId or projectName', 'identity', 'init');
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
      const cached = tokenCache.get(this.cacheKey, TOKEN_REFRESH_LEAD_MS);
      if (cached) return cached;
      const pending = inFlightAuth.get(this.cacheKey);
      if (pending) return pending;
    } else {
      tokenCache.delete(this.cacheKey);
    }

    const authPromise = this.performKeystoneAuth().finally(() => {
      if (inFlightAuth.get(this.cacheKey) === authPromise) inFlightAuth.delete(this.cacheKey);
    });
    inFlightAuth.set(this.cacheKey, authPromise);
    return authPromise;
  }

  async validateCredentials(): Promise<OpenStackCredentialValidationResult> {
    const session = await this.authenticate({ forceRefresh: true });
    const regions = await this.listRegions();
    return {
      valid: true,
      projectId: session.projectId,
      ...(session.projectName ? { projectName: session.projectName } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.userName ? { userName: session.userName } : {}),
      accountUid: buildOpenStackAccountUid(this.normalizedAuthUrl, session.projectId),
      regions: regions.map((r) => r.id),
      services: [...new Set(session.catalog.map((svc) => svc.type).filter(Boolean))],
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
      const parsed = mapRecords(data?.regions, (item) =>
        typeof item.id === 'string' && item.id.trim()
          ? {
              id: item.id.trim(),
              ...(readStr(item.description) ? { description: readStr(item.description) } : {}),
              parentRegionId: readNullStr(item.parent_region_id),
            }
          : null,
      );
      if (parsed.length > 0) return parsed;
    } catch (error) {
      if (!(error instanceof OpenStackRequestError && [401, 403, 404].includes(error.status))) {
        throw error;
      }
    }
    return catalogRegions.map((id) => ({ id }));
  }

  resolveEndpoint(session: OpenStackAuthSession, serviceType: OpenStackServiceType, regionId?: string): string {
    const resolved = this.tryResolveEndpoint(session, serviceType, regionId);
    if (!resolved) {
      const targetRegion = regionId ?? this.config.regionId;
      throw this.clientError(
        404,
        'ENDPOINT_NOT_FOUND',
        `OpenStack service endpoint '${serviceType}' not found in catalog${targetRegion ? ` for region '${targetRegion}'` : ''}`,
        serviceType,
        'resolveEndpoint',
      );
    }
    return resolved;
  }

  async hasService(serviceType: OpenStackServiceType, regionId?: string): Promise<boolean> {
    const session = await this.authenticate();
    return this.tryResolveEndpoint(session, serviceType, regionId) !== null;
  }

  // ==================== Compute (Nova) ====================

  async listAvailabilityZones(regionId?: string): Promise<OpenStackAvailabilityZone[]> {
    const data = await this.serviceJson<{ availabilityZoneInfo?: unknown }>('compute', 'listAvailabilityZones', 'GET', '/os-availability-zone', { regionId });
    return mapRecords(data?.availabilityZoneInfo, (item) => {
      if (typeof item.zoneName !== 'string') return null;
      const hosts = asRecord(item.hosts) ?? undefined;
      return { zoneName: item.zoneName, available: Boolean(asRecord(item.zoneState)?.available), ...(hosts ? { hosts } : {}) };
    });
  }

  async listFlavors(regionId?: string): Promise<OpenStackFlavor[]> {
    return sortOpenStackFlavors(
      await this.listCollection({
        service: 'compute', operation: 'listFlavors', path: '/flavors/detail',
        itemsKey: 'flavors', linksKey: 'flavors_links', requireStringId: true, regionId, parse: parseFlavor,
      }),
    );
  }

  async getComputeLimits(regionId?: string): Promise<OpenStackComputeLimits> {
    const abs = await this.fetchAbsoluteLimits('compute', 'getComputeLimits', regionId);
    return {
      maxTotalCores: readNum(abs.maxTotalCores) ?? 0,
      totalCoresUsed: readNum(abs.totalCoresUsed) ?? 0,
      maxTotalRAMSize: readNum(abs.maxTotalRAMSize) ?? 0,
      totalRAMUsed: readNum(abs.totalRAMUsed) ?? 0,
      maxTotalInstances: readNum(abs.maxTotalInstances) ?? 0,
      totalInstancesUsed: readNum(abs.totalInstancesUsed) ?? 0,
      maxTotalKeypairs: readNum(abs.maxTotalKeypairs),
      maxSecurityGroups: readNum(abs.maxSecurityGroups),
      maxTotalFloatingIps: readNum(abs.maxTotalFloatingIps),
    };
  }

  getServer(serverId: string, regionId?: string): Promise<OpenStackServer | null> {
    return this.getResourceOrNull('compute', 'getServer', 'serverId', serverId, (id) => `/servers/${id}`, parseServer, { unwrapKey: 'server', regionId });
  }

  listServers(
    filters: { name?: string; status?: string; limit?: number; marker?: string; tags?: string[]; allTenants?: boolean } = {},
    regionId?: string,
  ): Promise<OpenStackServer[]> {
    return this.listCollection({
      service: 'compute', operation: 'listServers', path: '/servers/detail',
      query: {
        name: filters.name, status: filters.status, limit: filters.limit, marker: filters.marker,
        tags: filters.tags?.length ? filters.tags.join(',') : undefined,
        all_tenants: filters.allTenants ? '1' : undefined,
      },
      itemsKey: 'servers', linksKey: 'servers_links', requireStringId: true, regionId, parse: parseServer,
    });
  }

  async serverAction(
    serverId: string,
    action: OpenStackServerAction,
    options: OpenStackServerActionOptions = {},
    regionId?: string,
  ): Promise<void> {
    const id = this.encodeId(serverId, 'serverId', 'compute', 'serverAction');
    const { url } = await this.resolveServiceUrl('compute', `/servers/${id}/action`, undefined, regionId);
    const payload = this.buildServerActionPayload(action, options);
    const rebuildExtraSecrets: string[] = [];
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (action === 'rebuild') {
      // Compute API >= 2.93 supports volume-backed (BFV) rebuild with Cinder reimage as well as user_data (>= 2.57).
      headers['OpenStack-API-Version'] = 'compute 2.93';
      if (options.rebuild?.adminPass) rebuildExtraSecrets.push(options.rebuild.adminPass);
      if (options.rebuild?.userData) {
        const encoded = encodeNovaUserDataBase64(options.rebuild.userData);
        const collapsed = options.rebuild.userData.replace(/\s+/g, ' ').trim();
        rebuildExtraSecrets.push(options.rebuild.userData, encoded);
        if (collapsed && collapsed !== options.rebuild.userData) rebuildExtraSecrets.push(collapsed);
      }
    }

    const sendAction = (reqHeaders: Record<string, string>) =>
      this.authedRequest({
        method: 'POST', url, headers: reqHeaders, body: JSON.stringify(payload),
        service: 'compute', operation: `serverAction:${action}`,
        ...(rebuildExtraSecrets.length ? { extraSecrets: rebuildExtraSecrets } : {}),
      });

    try {
      void (await sendAction(headers)).body?.cancel();
    } catch (error) {
      if (action === 'rebuild' && error instanceof OpenStackRequestError && error.status === 406) {
        // Older Nova clusters (< 2.93) reject 2.93 with 406; fall back to 2.57 (for user_data) or default.
        const fallbackHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        if (options.rebuild?.userData) fallbackHeaders['OpenStack-API-Version'] = 'compute 2.57';
        void (await sendAction(fallbackHeaders)).body?.cancel();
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
    const id = this.encodeId(serverId, 'serverId', 'compute', 'createServerImage');
    const { url } = await this.resolveServiceUrl('compute', `/servers/${id}/action`, undefined, regionId);
    const response = await this.authedRequest({
      method: 'POST', url,
      headers: { 'Content-Type': 'application/json', 'OpenStack-API-Version': 'compute 2.45' },
      body: JSON.stringify({ createImage: { name: input.name, ...(input.metadata ? { metadata: input.metadata } : {}) } }),
      service: 'compute', operation: 'createServerImage',
    });

    const location = response.headers.get('location') ?? undefined;
    const text = await response.text();
    let imageId: string | undefined;
    if (text.trim()) {
      try { imageId = readStr(asRecord(JSON.parse(text))?.image_id)?.trim(); } catch { /* older Nova returns empty body with Location */ }
    }
    if (!imageId && location) {
      const segment = location.replace(/\/+$/, '').split('/').pop()?.trim();
      if (segment && isOpenStackIdentifier(segment)) imageId = segment;
    }
    if (!imageId) {
      throw this.clientError(response.status, 'INVALID_CREATE_IMAGE_RESPONSE', 'Nova createImage did not return image_id or valid Location header', 'compute', 'createServerImage', false, readSafeRequestId(response.headers, this.secrets));
    }
    return { imageId, ...(location ? { location } : {}) };
  }

  async createNoVncConsole(serverId: string, regionId?: string): Promise<OpenStackNoVncConsole> {
    const id = this.encodeId(serverId, 'serverId', 'compute', 'createNoVncConsole');
    const data = await this.serviceJson<{ remote_console?: Record<string, unknown> }>(
      'compute', 'createNoVncConsole', 'POST', `/servers/${id}/remote-consoles`,
      { regionId, headers: { 'Content-Type': 'application/json', 'OpenStack-API-Version': 'compute 2.6' }, body: { remote_console: { protocol: 'vnc', type: 'novnc' } } },
    );
    const consoleObj = asRecord(data?.remote_console);
    const rawUrl = readStr(consoleObj?.url);
    if (!rawUrl) {
      throw this.clientError(502, 'INVALID_CONSOLE_RESPONSE', 'Nova remote-consoles response missing console URL', 'compute', 'createNoVncConsole');
    }
    return {
      type: readStr(consoleObj?.type) ?? 'novnc',
      protocol: readStr(consoleObj?.protocol) ?? 'vnc',
      url: rewriteNoVncConsoleUrl(rawUrl, this.config.novncPublicBaseUrl),
    };
  }

  async listServerVolumeAttachments(serverId: string, regionId?: string): Promise<OpenStackVolumeAttachment[]> {
    const id = this.encodeId(serverId, 'serverId', 'compute', 'listServerVolumeAttachments');
    const data = await this.serviceJson<{ volumeAttachments?: unknown }>('compute', 'listServerVolumeAttachments', 'GET', `/servers/${id}/os-volume_attachments`, { regionId });
    return mapRecords(data?.volumeAttachments, (item) => ({
      id: String(item.id ?? ''),
      volumeId: String(item.volumeId ?? item.volume_id ?? ''),
      serverId: String(item.serverId ?? item.server_id ?? serverId),
      device: readStr(item.device),
      deleteOnTermination: readBool(item.delete_on_termination),
      tag: readNullStr(item.tag),
    }));
  }

  async createServer(
    input: {
      name: string; imageRef: string; flavorRef: string; availabilityZone?: string; keyName?: string;
      networks: Array<{ port?: string; uuid?: string }>; metadata?: Record<string, string>;
      userDataBase64?: string; configDrive?: boolean; schedulerHints?: { group?: string };
    },
    regionId?: string,
  ): Promise<{ id: string; adminPass?: string }> {
    const data = await this.serviceJson<{ server?: { id?: string; adminPass?: string } }>('compute', 'createServer', 'POST', '/servers', {
      regionId,
      body: {
        server: {
          name: input.name, imageRef: input.imageRef, flavorRef: input.flavorRef, networks: input.networks,
          ...(input.availabilityZone ? { availability_zone: input.availabilityZone } : {}),
          ...(input.keyName ? { key_name: input.keyName } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
          ...(input.userDataBase64 ? { user_data: input.userDataBase64 } : {}),
          ...(input.configDrive !== undefined ? { config_drive: input.configDrive } : {}),
        },
        ...(input.schedulerHints?.group ? { 'os:scheduler_hints': { group: input.schedulerHints.group } } : {}),
      },
    });
    const id = readStr(data?.server?.id);
    if (!id) throw this.clientError(502, 'MISSING_SERVER_ID', 'Nova createServer response missing server.id', 'compute', 'createServer');
    return { id, ...(data?.server?.adminPass ? { adminPass: data.server.adminPass } : {}) };
  }

  async attachServerInterface(serverId: string, portId: string, regionId?: string): Promise<{ portId: string; macAddr: string; netId?: string }> {
    const sid = this.encodeId(serverId, 'serverId', 'compute', 'attachServerInterface');
    this.assertPathSegment(portId, 'portId', 'compute', 'attachServerInterface');
    const data = await this.serviceJson<{ interfaceAttachment?: Record<string, unknown> }>(
      'compute', 'attachServerInterface', 'POST', `/servers/${sid}/os-interface`,
      { regionId, body: { interfaceAttachment: { port_id: portId } } },
    );
    const attachment = asRecord(data?.interfaceAttachment) ?? {};
    return { portId: readStr(attachment.port_id) ?? portId, macAddr: readStr(attachment.mac_addr) ?? '', netId: readStr(attachment.net_id) };
  }

  async detachServerInterface(serverId: string, portId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    const sid = this.encodeId(serverId, 'serverId', 'compute', 'detachServerInterface');
    const pid = this.encodeId(portId, 'portId', 'compute', 'detachServerInterface');
    const { url } = await this.resolveServiceUrl('compute', `/servers/${sid}/os-interface/${pid}`, undefined, options.regionId);
    await this.deleteResource(url, 'compute', 'detachServerInterface', options.ignoreNotFound);
  }

  deleteServer(serverId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('compute', 'deleteServer', 'serverId', serverId, (id) => `/servers/${id}`, options);
  }

  // ==================== Network (Neutron) ====================

  listExternalNetworks(regionId?: string): Promise<OpenStackNetwork[]> {
    return this.listNetworks({ 'router:external': true }, regionId);
  }

  listNetworks(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackNetwork[]> {
    return this.listNeutron('listNetworks', '/networks', 'networks', parseNetwork, filters, regionId);
  }

  listSubnets(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackSubnet[]> {
    return this.listNeutron('listSubnets', '/subnets', 'subnets', parseSubnet, filters, regionId);
  }

  listPorts(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackPort[]> {
    return this.listNeutron('listPorts', '/ports', 'ports', parsePort, filters, regionId);
  }

  listRouters(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackRouter[]> {
    return this.listNeutron('listRouters', '/routers', 'routers', parseRouter, filters, regionId);
  }

  listFloatingIps(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackFloatingIp[]> {
    return this.listNeutron('listFloatingIps', '/floatingips', 'floatingips', parseFloatingIp, filters, regionId);
  }

  listSecurityGroups(filters: Record<string, string | boolean | undefined> = {}, regionId?: string): Promise<OpenStackSecurityGroup[]> {
    return this.listNeutron('listSecurityGroups', '/security-groups', 'security_groups', parseSecurityGroup, filters, regionId);
  }

  async listPortForwardings(floatingIpId: string, regionId?: string): Promise<OpenStackPortForwarding[]> {
    const id = this.encodeId(floatingIpId, 'floatingIpId', 'network', 'listPortForwardings');
    const data = await this.serviceJson<{ port_forwardings?: unknown }>('network', 'listPortForwardings', 'GET', `/floatingips/${id}/port_forwardings`, { regionId, version: 'v2.0' });
    return mapRecords(data?.port_forwardings, parsePortForwarding);
  }

  async hasExtension(alias: string, regionId?: string): Promise<boolean> {
    const id = this.encodeId(alias, 'alias', 'network', 'hasExtension');
    try {
      await this.serviceJson<{ extension?: unknown }>('network', 'hasExtension', 'GET', `/extensions/${id}`, { regionId, version: 'v2.0' });
      return true;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return false;
      throw error;
    }
  }

  async getNetworkQuotaDetails(regionId?: string, projectId?: string): Promise<OpenStackNetworkQuotaDetails> {
    const session = await this.authenticate();
    const resolvedProjectId = (projectId ?? this.config.projectId ?? session.projectId).trim();
    const encodedProjectId = this.encodeId(resolvedProjectId, 'projectId', 'network', 'getNetworkQuotaDetails');

    const parseQuotaDetail = (entry: unknown): OpenStackQuotaUsage => {
      const record = asRecord(entry);
      return record
        ? { limit: readNum(record.limit) ?? -1, used: readNum(record.used) ?? 0, reserved: readNum(record.reserved) ?? 0 }
        : { limit: readNum(entry) ?? -1, used: 0, reserved: 0 };
    };

    try {
      const data = await this.serviceJson<{ quota?: Record<string, unknown> }>(
        'network', 'getNetworkQuotaDetails', 'GET', `/quotas/${encodedProjectId}/details.json`, { regionId, version: 'v2.0' },
      );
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
      if (!(error instanceof OpenStackRequestError) || ![403, 404, 405, 501].includes(error.status)) throw error;
    }

    // Fallback for Neutron deployments without `quota_details`: read limits and count project resources.
    const projectFilter = { project_id: resolvedProjectId };
    const [quotaResp, routers, networks, subnets, ports, floatingIps, securityGroups] = await Promise.all([
      this.serviceJson<{ quota?: Record<string, unknown> }>('network', 'getNetworkQuotas', 'GET', `/quotas/${encodedProjectId}`, { regionId, version: 'v2.0' }),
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
    const projectSecurityGroups = scoped(securityGroups);
    const makeUsage = (key: string, used: number): OpenStackQuotaUsage => ({ limit: readNum(quota[key]) ?? -1, used, reserved: 0 });

    return {
      router: makeUsage('router', scoped(routers).length),
      network: makeUsage('network', scoped(networks).length),
      subnet: makeUsage('subnet', scoped(subnets).length),
      port: makeUsage('port', scoped(ports).length),
      floatingip: makeUsage('floatingip', scoped(floatingIps).length),
      securityGroup: makeUsage('security_group', projectSecurityGroups.length),
      securityGroupRule: makeUsage('security_group_rule', projectSecurityGroups.reduce((sum, sg) => sum + sg.securityGroupRules.length, 0)),
    };
  }

  async deletePortForwarding(floatingIpId: string, portForwardingId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    const fip = this.encodeId(floatingIpId, 'floatingIpId', 'network', 'deletePortForwarding');
    const pf = this.encodeId(portForwardingId, 'portForwardingId', 'network', 'deletePortForwarding');
    const { url } = await this.resolveServiceUrl('network', `/floatingips/${fip}/port_forwardings/${pf}`, undefined, options.regionId, 'v2.0');
    await this.deleteResource(url, 'network', 'deletePortForwarding', options.ignoreNotFound);
  }

  createFloatingIp(
    input: { floatingNetworkId: string; portId?: string; fixedIpAddress?: string; description?: string },
    regionId?: string,
  ): Promise<OpenStackFloatingIp> {
    return this.createNeutron('createFloatingIp', '/floatingips', 'floatingip', {
      floating_network_id: input.floatingNetworkId,
      ...(input.portId ? { port_id: input.portId } : {}),
      ...(input.fixedIpAddress ? { fixed_ip_address: input.fixedIpAddress } : {}),
      ...(input.description ? { description: input.description } : {}),
    }, 'MISSING_FLOATING_IP_ID', parseFloatingIp, regionId);
  }

  deleteFloatingIp(floatingIpId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deleteFloatingIp', 'floatingIpId', floatingIpId, (id) => `/floatingips/${id}`, options, 'v2.0');
  }

  async removeRouterInterface(routerId: string, target: { subnetId?: string; portId?: string }, options: OpenStackDeleteOptions = {}): Promise<void> {
    const id = this.encodeId(routerId, 'routerId', 'network', 'removeRouterInterface');
    if (!target.subnetId && !target.portId) {
      throw this.clientError(400, 'INVALID_ROUTER_INTERFACE', 'removeRouterInterface requires subnetId or portId', 'network', 'removeRouterInterface');
    }
    return this.updateRouterInterface('remove', id, target, options, true);
  }

  addRouterInterface(routerId: string, target: { subnetId?: string; portId?: string }, regionId?: string): Promise<void> {
    return this.updateRouterInterface('add', routerId, target, { regionId });
  }

  deleteRouter(routerId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deleteRouter', 'routerId', routerId, (id) => `/routers/${id}`, options, 'v2.0');
  }

  createNetwork(input: { name: string; description?: string; adminStateUp?: boolean }, regionId?: string): Promise<OpenStackNetwork> {
    return this.createNeutron('createNetwork', '/networks', 'network', {
      name: input.name, admin_state_up: input.adminStateUp ?? true,
      ...(input.description ? { description: input.description } : {}),
    }, 'MISSING_NETWORK_ID', parseNetwork, regionId);
  }

  createSubnet(
    input: { name: string; networkId: string; cidr: string; ipVersion?: number; enableDhcp?: boolean; dnsNameservers?: string[]; description?: string },
    regionId?: string,
  ): Promise<OpenStackSubnet> {
    return this.createNeutron('createSubnet', '/subnets', 'subnet', {
      name: input.name, network_id: input.networkId, cidr: input.cidr,
      ip_version: input.ipVersion ?? 4, enable_dhcp: input.enableDhcp ?? true,
      ...(input.dnsNameservers?.length ? { dns_nameservers: input.dnsNameservers } : {}),
      ...(input.description ? { description: input.description } : {}),
    }, 'MISSING_SUBNET_ID', parseSubnet, regionId);
  }

  createSecurityGroup(input: { name: string; description?: string }, regionId?: string): Promise<OpenStackSecurityGroup> {
    return this.createNeutron('createSecurityGroup', '/security-groups', 'security_group', {
      name: input.name, ...(input.description ? { description: input.description } : {}),
    }, 'MISSING_SECURITY_GROUP_ID', parseSecurityGroup, regionId);
  }

  async createSecurityGroupRule(
    input: {
      securityGroupId: string; direction: 'ingress' | 'egress'; ethertype?: 'IPv4' | 'IPv6';
      protocol?: string; portRangeMin?: number; portRangeMax?: number; remoteIpPrefix?: string; description?: string;
    },
    regionId?: string,
  ): Promise<Record<string, unknown>> {
    const data = await this.serviceJson<{ security_group_rule?: Record<string, unknown> }>('network', 'createSecurityGroupRule', 'POST', '/security-group-rules', {
      regionId, version: 'v2.0',
      body: {
        security_group_rule: {
          security_group_id: input.securityGroupId, direction: input.direction, ethertype: input.ethertype ?? 'IPv4',
          ...(input.protocol ? { protocol: input.protocol } : {}),
          ...(input.portRangeMin !== undefined ? { port_range_min: input.portRangeMin } : {}),
          ...(input.portRangeMax !== undefined ? { port_range_max: input.portRangeMax } : {}),
          ...(input.remoteIpPrefix ? { remote_ip_prefix: input.remoteIpPrefix } : {}),
          ...(input.description ? { description: input.description } : {}),
        },
      },
    });
    return asRecord(data?.security_group_rule) ?? {};
  }

  createRouter(input: { name: string; externalNetworkId?: string; description?: string }, regionId?: string): Promise<OpenStackRouter> {
    return this.createNeutron('createRouter', '/routers', 'router', {
      name: input.name, admin_state_up: true,
      ...(input.description ? { description: input.description } : {}),
      ...(input.externalNetworkId ? { external_gateway_info: { network_id: input.externalNetworkId } } : {}),
    }, 'MISSING_ROUTER_ID', parseRouter, regionId);
  }

  createPort(
    input: { name: string; networkId: string; subnetId?: string; ipAddress?: string; securityGroups?: string[]; description?: string; adminStateUp?: boolean },
    regionId?: string,
  ): Promise<OpenStackPort> {
    return this.createNeutron('createPort', '/ports', 'port', {
      name: input.name, network_id: input.networkId, admin_state_up: input.adminStateUp ?? true,
      ...(input.description ? { description: input.description } : {}),
      ...(input.securityGroups ? { security_groups: input.securityGroups } : {}),
      ...(input.subnetId ? { fixed_ips: [{ subnet_id: input.subnetId, ...(input.ipAddress ? { ip_address: input.ipAddress } : {}) }] } : {}),
    }, 'MISSING_PORT_ID', parsePort, regionId);
  }

  deletePort(portId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deletePort', 'portId', portId, (id) => `/ports/${id}`, options, 'v2.0');
  }

  deleteSubnet(subnetId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deleteSubnet', 'subnetId', subnetId, (id) => `/subnets/${id}`, options, 'v2.0');
  }

  deleteNetwork(networkId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deleteNetwork', 'networkId', networkId, (id) => `/networks/${id}`, options, 'v2.0');
  }

  deleteSecurityGroup(securityGroupId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('network', 'deleteSecurityGroup', 'securityGroupId', securityGroupId, (id) => `/security-groups/${id}`, options, 'v2.0');
  }

  // ==================== Image (Glance v2) ====================

  listImages(
    filters: { visibility?: string; status?: string; owner?: string; name?: string; tag?: string; limit?: number; maxPages?: number } = {},
    regionId?: string,
  ): Promise<OpenStackImage[]> {
    return this.listCollection({
      service: 'image', operation: 'listImages', path: '/images', versionPath: 'v2',
      query: { visibility: filters.visibility, status: filters.status, owner: filters.owner, name: filters.name, tag: filters.tag, limit: filters.limit },
      itemsKey: 'images', nextField: 'next', maxPages: filters.maxPages ?? MAX_PAGINATION_PAGES,
      requireStringId: true, regionId, parse: parseImage,
    });
  }

  getImage(imageId: string, regionId?: string): Promise<OpenStackImage | null> {
    return this.getResourceOrNull('image', 'getImage', 'imageId', imageId, (id) => `/images/${id}`, parseImage, { versionPath: 'v2', regionId });
  }

  async createImageRecord(input: OpenStackCreateImageInput, regionId?: string): Promise<OpenStackImage> {
    const data = await this.serviceJson<Record<string, unknown>>('image', 'createImageRecord', 'POST', '/images', {
      regionId, version: 'v2', headers: { 'Content-Type': 'application/json' },
      body: {
        name: input.name, disk_format: input.diskFormat, container_format: input.containerFormat ?? 'bare',
        ...(input.visibility ? { visibility: input.visibility } : {}),
        ...(input.minDisk !== undefined ? { min_disk: input.minDisk } : {}),
        ...(input.minRam !== undefined ? { min_ram: input.minRam } : {}),
        ...(input.osType ? { os_type: input.osType } : {}),
        ...(input.osDistro ? { os_distro: input.osDistro } : {}),
        ...(input.architecture ? { architecture: input.architecture } : {}),
        ...(input.hwFirmwareType ? { hw_firmware_type: input.hwFirmwareType } : {}),
        ...(input.tags?.length ? { tags: input.tags } : {}),
        ...(input.properties ?? {}),
      },
    });
    return parseImage(data);
  }

  async uploadImageDataStream(
    imageId: string,
    data: OpenStackUploadStreamData,
    options: { contentLength?: number; regionId?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {},
  ): Promise<void> {
    const id = this.encodeId(imageId, 'imageId', 'image', 'uploadImageDataStream');
    const { url } = await this.resolveServiceUrl('image', `/images/${id}/file`, undefined, options.regionId, 'v2');
    const response = await this.authedRequest({
      method: 'PUT', url,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(options.contentLength !== undefined ? { 'Content-Length': String(options.contentLength) } : {}),
      },
      body: data, timeoutMs: options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS, abortSignal: options.abortSignal,
      service: 'image', operation: 'uploadImageDataStream',
      allow401Retry: data instanceof Uint8Array || Buffer.isBuffer(data),
    });
    void response.body?.cancel();
  }

  async updateImageProperties(imageId: string, properties: Record<string, string | null>, regionId?: string): Promise<OpenStackImage> {
    const id = this.encodeId(imageId, 'imageId', 'image', 'updateImageProperties');
    const current = await this.getImage(imageId, regionId);
    if (!current) throw this.clientError(404, 'IMAGE_NOT_FOUND', 'OpenStack Glance image not found', 'image', 'updateImageProperties');
    const entries = Object.entries(properties);
    if (entries.length === 0) return current;

    const existingKeys = new Set<string>(Object.keys(current.properties));
    if (current.osType) existingKeys.add('os_type');
    if (current.osDistro) existingKeys.add('os_distro');
    if (current.architecture) existingKeys.add('architecture');
    if (current.hwFirmwareType) existingKeys.add('hw_firmware_type');

    const patchOps: Array<{ op: 'add' | 'replace' | 'remove'; path: string; value?: string }> = [];
    for (const [key, value] of entries) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
        throw this.clientError(400, 'INVALID_IMAGE_PROPERTY', `Invalid Glance image property name: ${key}`, 'image', 'updateImageProperties');
      }
      if (value === null) {
        if (existingKeys.has(key)) patchOps.push({ op: 'remove', path: `/${key}` });
      } else {
        patchOps.push({ op: existingKeys.has(key) ? 'replace' : 'add', path: `/${key}`, value });
      }
    }
    if (patchOps.length === 0) return current;

    const data = await this.serviceJson<Record<string, unknown>>('image', 'updateImageProperties', 'PATCH', `/images/${id}`, {
      regionId, version: 'v2', headers: { 'Content-Type': 'application/openstack-images-v2.1-json-patch' }, body: patchOps,
    });
    return parseImage(data);
  }

  deleteImage(imageId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('image', 'deleteImage', 'imageId', imageId, (id) => `/images/${id}`, options, 'v2');
  }

  // ==================== Volume (Cinder v3) & Object Store Check ====================

  async getVolumeLimits(regionId?: string): Promise<OpenStackVolumeLimits> {
    const abs = await this.fetchAbsoluteLimits('volumev3', 'getVolumeLimits', regionId);
    return {
      maxTotalVolumes: readNum(abs.maxTotalVolumes) ?? -1,
      totalVolumesUsed: readNum(abs.totalVolumesUsed) ?? 0,
      maxTotalVolumeGigabytes: readNum(abs.maxTotalVolumeGigabytes) ?? -1,
      totalGigabytesUsed: readNum(abs.totalGigabytesUsed) ?? 0,
      maxTotalSnapshots: readNum(abs.maxTotalSnapshots),
      totalSnapshotsUsed: readNum(abs.totalSnapshotsUsed),
    };
  }

  async checkObjectStoreEndpoint(regionId?: string): Promise<{ configured: boolean; available: boolean }> {
    const overrideUrl = this.config.endpointOverrides?.objectStore?.trim();
    const targetUrl = overrideUrl
      ? this.validateOverrideUrl(overrideUrl, 'object-store', 'objectStore', 'checkObjectStoreEndpoint', 400, 'ENDPOINT_HTTPS_DOWNGRADE')
      : this.resolveCatalogEndpoint(await this.authenticate(), ['object-store'], 'object-store', 'checkObjectStoreEndpoint', regionId, 'ENDPOINT_HTTPS_DOWNGRADE', true);
    if (!targetUrl) return { configured: false, available: true };
    void (await this.authedRequest({ method: 'HEAD', url: targetUrl, service: 'object-store', operation: 'checkObjectStoreEndpoint' })).body?.cancel();
    return { configured: true, available: true };
  }

  getVolume(volumeId: string, regionId?: string): Promise<OpenStackVolume | null> {
    return this.getResourceOrNull('volumev3', 'getVolume', 'volumeId', volumeId, (id) => `/volumes/${id}`, parseVolume, { unwrapKey: 'volume', regionId });
  }

  listVolumes(filters: { name?: string; status?: string; limit?: number; marker?: string } = {}, regionId?: string): Promise<OpenStackVolume[]> {
    return this.listCollection({
      service: 'volumev3', operation: 'listVolumes', path: '/volumes/detail', query: filters,
      itemsKey: 'volumes', linksKey: 'volumes_links', regionId, parse: parseVolume,
    });
  }

  listSnapshots(filters: { volumeId?: string; status?: string; name?: string; limit?: number; marker?: string } = {}, regionId?: string): Promise<OpenStackSnapshot[]> {
    return this.listCollection({
      service: 'volumev3', operation: 'listSnapshots', path: '/snapshots/detail',
      query: { volume_id: filters.volumeId, status: filters.status, name: filters.name, limit: filters.limit, marker: filters.marker },
      itemsKey: 'snapshots', linksKey: 'snapshots_links', regionId, parse: parseSnapshot,
    });
  }

  getSnapshot(snapshotId: string, regionId?: string): Promise<OpenStackSnapshot | null> {
    return this.getResourceOrNull('volumev3', 'getSnapshot', 'snapshotId', snapshotId, (id) => `/snapshots/${id}`, parseSnapshot, { unwrapKey: 'snapshot', regionId });
  }

  deleteSnapshot(snapshotId: string, options: OpenStackDeleteOptions = {}): Promise<void> {
    return this.deleteById('volumev3', 'deleteSnapshot', 'snapshotId', snapshotId, (id) => `/snapshots/${id}`, options);
  }

  deleteVolume(volumeId: string, options: OpenStackDeleteOptions & { cascade?: boolean } = {}): Promise<void> {
    return this.deleteById('volumev3', 'deleteVolume', 'volumeId', volumeId, (id) => `/volumes/${id}`, options, undefined, options.cascade ? { cascade: 'true' } : undefined);
  }

  // ==================== Internals ====================

  private clientError(
    status: number, code: string, message: string, service: string, operation: string, retryable = false, requestId?: string,
  ): OpenStackRequestError {
    return new OpenStackRequestError({ status, code, message, service, operation, retryable, ...(requestId ? { requestId } : {}) });
  }

  private async fetchAbsoluteLimits(service: 'compute' | 'volumev3', operation: string, regionId?: string): Promise<Record<string, unknown>> {
    const data = await this.serviceJson<{ limits?: { absolute?: Record<string, unknown> } }>(service, operation, 'GET', '/limits', { regionId });
    return asRecord(data?.limits?.absolute) ?? {};
  }

  private async updateRouterInterface(
    action: 'add' | 'remove',
    routerId: string,
    target: { subnetId?: string; portId?: string },
    options: OpenStackDeleteOptions = {},
    alreadyEncoded = false,
  ): Promise<void> {
    const operation = action === 'add' ? 'addRouterInterface' : 'removeRouterInterface';
    const id = alreadyEncoded ? routerId : this.encodeId(routerId, 'routerId', 'network', operation);
    const { url } = await this.resolveServiceUrl('network', `/routers/${id}/${action}_router_interface`, undefined, options.regionId, 'v2.0');
    try {
      const response = await this.authedRequest({
        method: 'PUT', url, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(target.subnetId ? { subnet_id: target.subnetId } : {}),
          ...(target.portId ? { port_id: target.portId } : {}),
        }),
        service: 'network', operation,
      });
      void response.body?.cancel();
    } catch (error) {
      if (action === 'remove' && options.ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) return;
      throw error;
    }
  }

  private encodeId(value: string, field: string, service: string, operation: string): string {
    this.assertPathSegment(value, field, service, operation);
    return encodeURIComponent(value);
  }

  private async serviceJson<T>(
    service: OpenStackServiceType,
    operation: string,
    method: HttpMethod,
    path: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      regionId?: string;
      version?: string;
      headers?: Record<string, string>;
      body?: unknown;
    } = {},
  ): Promise<T> {
    const { url } = await this.resolveServiceUrl(service, path, opts.query, opts.regionId, opts.version);
    return this.authedJsonRequest<T>({
      method, url, headers: opts.headers,
      body: opts.body !== undefined ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
      service, operation,
    });
  }

  private buildServerActionPayload(action: OpenStackServerAction, options: OpenStackServerActionOptions): Record<string, unknown> {
    if (action === 'reboot') return { reboot: { type: options.rebootType ?? 'SOFT' } };
    if (action !== 'rebuild') return { [action]: null };
    if (!options.rebuild?.imageRef?.trim()) {
      throw this.clientError(400, 'INVALID_REBUILD_OPTIONS', 'Nova rebuild action requires rebuild.imageRef', 'compute', 'serverAction');
    }
    const normalizedUserData = options.rebuild.userData ? encodeNovaUserDataBase64(options.rebuild.userData) : undefined;
    return {
      rebuild: {
        imageRef: options.rebuild.imageRef.trim(),
        ...(options.rebuild.name ? { name: options.rebuild.name } : {}),
        ...(options.rebuild.adminPass ? { adminPass: options.rebuild.adminPass } : {}),
        ...(options.rebuild.metadata ? { metadata: options.rebuild.metadata } : {}),
        ...(normalizedUserData ? { user_data: normalizedUserData } : {}),
      },
    };
  }

  private async performKeystoneAuth(): Promise<OpenStackAuthSession> {
    const authPayload =
      this.config.authType === 'application_credential'
        ? {
            auth: {
              identity: {
                methods: ['application_credential'],
                application_credential: { id: this.config.accessKeyId.trim(), secret: this.config.accessKeySecret },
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
                        name: this.config.projectDomainName?.trim() || this.config.userDomainName?.trim() || 'Default',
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

    const requestId = readSafeRequestId(response.headers, this.secrets);
    const token = response.headers.get('x-subject-token')?.trim();
    if (!token) {
      throw this.clientError(response.status, 'MISSING_SUBJECT_TOKEN', 'Keystone v3 auth response missing X-Subject-Token header', 'identity', 'authenticate', false, requestId);
    }

    let body: Record<string, unknown> | null = null;
    try { body = asRecord(await response.json()); } catch { body = null; }
    const tokenObj = asRecord(body?.token);
    const projectObj = asRecord(tokenObj?.project);
    const userObj = asRecord(tokenObj?.user);
    const expiresAtRaw = readStr(tokenObj?.expires_at);
    const issuedAtRaw = readStr(tokenObj?.issued_at);
    const projectId = readStr(projectObj?.id);

    if (!expiresAtRaw || !projectId) {
      throw this.clientError(502, 'INVALID_TOKEN_PAYLOAD', 'Keystone v3 token payload missing expires_at or scoped project.id', 'identity', 'authenticate', false, requestId);
    }
    if (this.config.projectId?.trim() && this.config.projectId.trim() !== projectId) {
      throw this.clientError(403, 'PROJECT_SCOPE_MISMATCH', 'Authenticated Keystone project does not match configured projectId', 'identity', 'authenticate', false, requestId);
    }

    const expiresAt = new Date(expiresAtRaw);
    if (!Number.isFinite(expiresAt.getTime())) {
      throw this.clientError(502, 'INVALID_TOKEN_EXPIRY', 'Keystone v3 token expires_at is not a valid timestamp', 'identity', 'authenticate');
    }

    const catalog: OpenStackCatalogService[] = mapRecords(tokenObj?.catalog, (entry) =>
      typeof entry.type === 'string'
        ? {
            id: readStr(entry.id), type: entry.type, name: readStr(entry.name),
            endpoints: mapRecords(entry.endpoints, (ep): OpenStackCatalogEndpoint | null =>
              typeof ep.url === 'string'
                ? { id: readStr(ep.id), interface: String(ep.interface ?? 'public'), region: readNullStr(ep.region), region_id: readNullStr(ep.region_id), url: ep.url }
                : null,
            ),
          }
        : null,
    );

    const dateHeader = response.headers.get('date');
    const remoteMs = dateHeader ? Date.parse(dateHeader) : Number.NaN;
    const clockSkewSeconds = Number.isFinite(remoteMs) ? Math.round((remoteMs - Date.now()) / 1000) : undefined;
    const clockSkewWarning =
      clockSkewSeconds !== undefined && Math.abs(clockSkewSeconds) > 30
        ? `检测到平台主机与 OpenStack 控制面时钟偏差 ${clockSkewSeconds} 秒（阈值 ±30 秒），可能导致 Keystone Token 过期异常或签名失败，请尽快配置 NTP/Chrony 时间同步。`
        : undefined;

    const catalogRegions = this.extractCatalogRegions(catalog);
    const session: OpenStackAuthSession = {
      token,
      expiresAt,
      ...(issuedAtRaw && Number.isFinite(new Date(issuedAtRaw).getTime()) ? { issuedAt: new Date(issuedAtRaw) } : {}),
      projectId,
      projectName: readStr(projectObj?.name),
      userId: readStr(userObj?.id),
      userName: readStr(userObj?.name),
      catalog,
      resolvedRegion: this.config.regionId || catalogRegions[0],
      ...(clockSkewSeconds !== undefined ? { clockSkewSeconds } : {}),
      ...(clockSkewWarning ? { clockSkewWarning } : {}),
    };

    tokenCache.set(this.cacheKey, session, session.expiresAt.getTime(), TOKEN_REFRESH_LEAD_MS);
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

  private validateOverrideUrl(
    overrideUrl: string,
    service: string,
    overrideKey: string,
    operation: string,
    downgradeStatus: number,
    downgradeCode: string,
  ): string {
    const parsed = validateOpenStackEndpointUrl(overrideUrl);
    if (!parsed) {
      throw this.clientError(
        400,
        'INVALID_ENDPOINT_OVERRIDE',
        `OpenStack endpointOverrides.${overrideKey} is invalid or targets a blocked metadata host`,
        service,
        operation,
      );
    }
    if (this.normalizedAuthUrl.startsWith('https://') && this.config.endpointInterface !== 'internal' && parsed.protocol !== 'https:') {
      throw this.clientError(
        downgradeStatus,
        downgradeCode,
        `Refusing to downgrade HTTPS OpenStack session to plaintext HTTP endpoint override for service '${service}'`,
        service,
        operation,
      );
    }
    return overrideUrl.replace(/\/+$/, '');
  }

  private resolveCatalogEndpoint(
    session: OpenStackAuthSession,
    aliases: readonly string[],
    service: string,
    operation: string,
    regionId: string | undefined,
    downgradeCode: string,
    failFastOnDowngrade = false,
  ): string | null {
    const authIsHttps = this.normalizedAuthUrl.startsWith('https://');
    const explicitInternal = this.config.endpointInterface === 'internal';
    const targetRegion = (regionId ?? this.config.regionId)?.trim();
    const interfaceOrder = explicitInternal ? ['internal', 'public'] : ['public', 'internal'];
    let sawInsecureFallback = false;

    for (const alias of aliases) {
      const endpoints = session.catalog.filter((svc) => svc.type === alias).flatMap((svc) => svc.endpoints);
      if (endpoints.length === 0) continue;
      const regionMatched = targetRegion
        ? endpoints.filter((ep) => (ep.region_id ?? ep.region) === targetRegion)
        : endpoints;

      for (const iface of interfaceOrder) {
        for (const candidate of regionMatched.filter((ep) => ep.interface === iface && ep.url.trim())) {
          const parsed = validateOpenStackEndpointUrl(candidate.url);
          if (!parsed) continue;
          if (authIsHttps && !explicitInternal && parsed.protocol !== 'https:') {
            if (failFastOnDowngrade) {
              throw this.clientError(
                502,
                downgradeCode,
                `OpenStack ${service} catalog endpoint refuses HTTP downgrade when authUrl uses HTTPS`,
                service,
                operation,
              );
            }
            sawInsecureFallback = true;
            continue;
          }
          return candidate.url.trim().replace(/\/+$/, '');
        }
      }
    }

    if (sawInsecureFallback) {
      throw this.clientError(
        502,
        downgradeCode,
        `Refusing to downgrade HTTPS OpenStack session to plaintext HTTP endpoint for service '${service}'`,
        service,
        operation,
      );
    }
    return null;
  }

  private tryResolveEndpoint(
    session: OpenStackAuthSession,
    serviceType: OpenStackServiceType,
    regionId?: string,
  ): string | null {
    const overrideUrl = this.config.endpointOverrides?.[serviceType]?.trim();
    if (overrideUrl) {
      return this.validateOverrideUrl(overrideUrl, serviceType, serviceType, 'resolveEndpoint', 502, 'INSECURE_ENDPOINT_DOWNGRADE');
    }
    return this.resolveCatalogEndpoint(
      session,
      SERVICE_TYPE_ALIASES[serviceType],
      serviceType,
      'resolveEndpoint',
      regionId,
      'INSECURE_ENDPOINT_DOWNGRADE',
    );
  }

  private async resolveServiceUrl(
    serviceType: OpenStackServiceType,
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    regionId?: string,
    versionPath?: string,
  ): Promise<{ url: string; rawBase: string; base: string }> {
    const session = await this.authenticate();
    const rawBase = this.resolveEndpoint(session, serviceType, regionId);
    const base = versionPath ? ensureVersionedBaseUrl(rawBase, versionPath) : rawBase;
    return { url: appendQuery(base, path, query), rawBase, base };
  }

  private async listCollection<T>(input: {
    service: OpenStackServiceType;
    operation: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    itemsKey: string;
    linksKey?: string;
    nextField?: string;
    maxPages?: number;
    requireStringId?: boolean;
    versionPath?: string;
    regionId?: string;
    parse: (raw: Record<string, unknown>) => T;
  }): Promise<T[]> {
    const { url, rawBase, base } = await this.resolveServiceUrl(input.service, input.path, input.query, input.regionId, input.versionPath);
    return paginateOpenStackLinks({
      ...input,
      baseUrl: input.nextField ? rawBase : base,
      initialUrl: url,
      fetchPage: (nextUrl) => this.authedJsonRequest<Record<string, unknown>>({ method: 'GET', url: nextUrl, service: input.service, operation: input.operation }),
    });
  }

  private listNeutron<T>(
    operation: string, path: string, itemsKey: string, parse: (raw: Record<string, unknown>) => T,
    filters: Record<string, string | boolean | undefined>, regionId?: string,
  ): Promise<T[]> {
    return this.listCollection({
      service: 'network', operation, path, query: filters, itemsKey, linksKey: `${itemsKey}_links`, versionPath: 'v2.0', regionId, parse,
    });
  }

  private async createNeutron<T>(
    operation: string, path: string, wrapperKey: string, payload: Record<string, unknown>,
    missingCode: string, parse: (raw: Record<string, unknown>) => T, regionId?: string,
  ): Promise<T> {
    const data = await this.serviceJson<Record<string, unknown>>('network', operation, 'POST', path, {
      regionId, version: 'v2.0', body: { [wrapperKey]: payload },
    });
    const raw = asRecord(data?.[wrapperKey]);
    if (!raw || !readStr(raw.id)) {
      throw this.clientError(502, missingCode, `Neutron ${operation} response missing ${wrapperKey}.id`, 'network', operation);
    }
    return parse(raw);
  }

  private async getResourceOrNull<T>(
    service: OpenStackServiceType, operation: string, idField: string, id: string,
    buildPath: (encodedId: string) => string, parse: (raw: Record<string, unknown>) => T,
    options: { unwrapKey?: string; versionPath?: string; regionId?: string } = {},
  ): Promise<T | null> {
    const encodedId = this.encodeId(id, idField, service, operation);
    try {
      const data = await this.serviceJson<Record<string, unknown>>(service, operation, 'GET', buildPath(encodedId), {
        regionId: options.regionId, version: options.versionPath,
      });
      const target = options.unwrapKey ? asRecord(data?.[options.unwrapKey]) : data;
      return target ? parse(target) : null;
    } catch (error) {
      if (error instanceof OpenStackRequestError && error.status === 404) return null;
      throw error;
    }
  }

  private async deleteById(
    service: OpenStackServiceType, operation: string, idField: string, id: string,
    buildPath: (encodedId: string) => string, options: OpenStackDeleteOptions = {},
    versionPath?: string, query?: Record<string, string | number | boolean | undefined>,
  ): Promise<void> {
    const encodedId = this.encodeId(id, idField, service, operation);
    const { url } = await this.resolveServiceUrl(service, buildPath(encodedId), query, options.regionId, versionPath);
    await this.deleteResource(url, service, operation, options.ignoreNotFound);
  }

  private assertPathSegment(value: string, field: string, service: string, operation: string): void {
    if (typeof value !== 'string' || !value.trim() || /[/\\?#\s]/.test(value)) {
      throw this.clientError(400, 'INVALID_IDENTIFIER', `Invalid OpenStack ${field}`, service, operation);
    }
  }

  private async deleteResource(url: string, service: string, operation: string, ignoreNotFound = false): Promise<void> {
    try {
      const response = await this.authedRequest({ method: 'DELETE', url, service, operation });
      void response.body?.cancel();
    } catch (error) {
      if (ignoreNotFound && error instanceof OpenStackRequestError && error.status === 404) return;
      throw error;
    }
  }

  private async authedJsonRequest<T>(input: {
    method: HttpMethod;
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
    if (!text.trim()) return {} as T;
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
    method: HttpMethod;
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
        headers: { ...(input.headers ?? {}), 'X-Auth-Token': session.token },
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
        if (tokenCache.get(this.cacheKey)?.token === usedToken) tokenCache.delete(this.cacheKey);
        return runWithToken(false);
      }
      throw error;
    }
  }

  private async executeRequest(options: LowLevelRequestOptions): Promise<Response> {
    const activeSecrets = options.extraSecrets?.length ? [...this.secrets, ...options.extraSecrets] : this.secrets;

    const runOnce = async (): Promise<Response> => {
      let response: Response;
      try {
        response = await dispatchOpenStackHttp({
          url: options.url,
          method: options.method,
          headers: options.headers,
          body: options.body,
          timeoutMs: options.timeoutMs ?? this.timeoutMs,
          abortSignal: options.abortSignal,
          fetchImpl: this.config.fetchImpl,
          insecure: this.config.insecure,
          caCert: this.config.caCert,
        });
      } catch (error) {
        const aborted = Boolean(options.abortSignal?.aborted);
        throw this.clientError(
          0,
          aborted ? 'REQUEST_ABORTED' : 'NETWORK_OR_TIMEOUT',
          `OpenStack ${options.service}:${options.operation} ${aborted ? 'aborted' : 'network or timeout error'}: ${sanitizeErrorSnippet(error instanceof Error ? error.message : String(error), activeSecrets)}`,
          options.service,
          options.operation,
          !aborted,
        );
      }

      if (!response.ok) {
        const requestId = readSafeRequestId(response.headers, activeSecrets);
        const detail = this.extractErrorDetail(await response.text().catch(() => ''));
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

    if (!options.retryable || this.maxRetries <= 0) return runOnce();
    return retryReadOnlyCloudRequest(runOnce, {
      maxRetries: this.maxRetries,
      isRetryable: (error) => error instanceof OpenStackRequestError && error.retryable,
    });
  }

  private extractErrorDetail(bodyText: string): { code?: string; message?: string } {
    if (!bodyText.trim()) return {};
    try {
      const parsed = asRecord(JSON.parse(bodyText));
      if (!parsed) return { message: bodyText };
      const keystoneError = asRecord(parsed.error);
      if (keystoneError) {
        return {
          code: readStr(keystoneError.title)?.replace(/\s+/g, '_').toUpperCase(),
          message: readStr(keystoneError.message),
        };
      }
      const neutronError = asRecord(parsed.NeutronError);
      if (neutronError) {
        return { code: readStr(neutronError.type), message: readStr(neutronError.message) };
      }
      for (const [key, value] of Object.entries(parsed)) {
        const nested = asRecord(value);
        if (nested && typeof nested.message === 'string') return { code: key, message: nested.message };
      }
      if (typeof parsed.message === 'string') return { message: parsed.message };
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
