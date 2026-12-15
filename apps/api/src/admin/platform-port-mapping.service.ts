import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import {
  runInSystemCloudWorkspaceScope,
  type CloudWorkspaceProvider,
} from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import {
  ALWAYS_FORBIDDEN_TARGET_PORTS,
  collectOpenStackControlPlaneIps,
  collectPlatformInternalIps,
  validateForwardTarget,
} from '../gateway/port-mapping-target-guard';
import type { SessionUserProfile } from './admin-user-auth';
import {
  normalizePlatformIngressHost,
  type OpenStackProviderConfig,
  type OpenStackTargetAccessMode,
} from './openstack-types';

export type PlatformPortMappingResourceType =
  | 'single_vm'
  | 'single_container'
  | 'range_dnat'
  | 'range_vm';

export type PlatformAccessEntry = {
  id: string;
  resourceType: PlatformPortMappingResourceType;
  resourceId: string;
  nodeKey: string | null;
  label: string;
  protocol: string;
  publicHost: string;
  publicPort: number;
  targetPort: number;
  accessAddress: string;
};

export type GatewayActivePortMapping = {
  id: string;
  cloudWorkspaceId: string;
  resourceType: string;
  resourceId: string;
  nodeKey: string | null;
  label: string;
  protocol: string;
  publicHost: string;
  publicPort: number;
  targetIp: string;
  targetPort: number;
};

export type AllocatePlatformPortMappingInput = {
  cloudWorkspaceId: string;
  resourceType: PlatformPortMappingResourceType;
  resourceId: string;
  nodeKey?: string | null;
  label: string;
  protocol?: string;
  targetIp: string;
  targetPort: number;
  publicHost?: string;
  providerConfig?: OpenStackProviderConfig | null;
  controlPlaneIps?: ReadonlySet<string>;
};

export type WorkspacePortMappingConfig = {
  provider: CloudWorkspaceProvider | null;
  targetAccessMode: OpenStackTargetAccessMode;
  publicHost: string;
  providerConfig: OpenStackProviderConfig | null;
  controlPlaneIps: Set<string>;
};

const DEFAULT_PORT_RANGE_START = 32000;
const DEFAULT_PORT_RANGE_END = 32099;
const MAX_CUSTOM_EXTRA_PORTS_PER_VM = 5;
const MAX_PORT_ALLOCATION_RETRIES = 24;

export function resolvePortMappingPoolRange(env: NodeJS.ProcessEnv = process.env): {
  start: number;
  end: number;
} {
  const rawStart = env.OPENSTACK_PORT_MAPPING_RANGE_START?.trim();
  const rawEnd = env.OPENSTACK_PORT_MAPPING_RANGE_END?.trim();
  const start = rawStart ? Number.parseInt(rawStart, 10) : DEFAULT_PORT_RANGE_START;
  const end = rawEnd ? Number.parseInt(rawEnd, 10) : DEFAULT_PORT_RANGE_END;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1024 || end > 65535 || start > end) {
    return { start: DEFAULT_PORT_RANGE_START, end: DEFAULT_PORT_RANGE_END };
  }
  return { start, end };
}

export function resolvePlatformPortMappingPublicHost(
  providerConfig?: OpenStackProviderConfig | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configuredHost = providerConfig?.platformIngressHost?.trim();
  if (configuredHost) {
    try {
      return normalizePlatformIngressHost(configuredHost);
    } catch {
      // Fall through to env fallbacks if stored value is malformed.
    }
  }
  const envHost = env.OPENSTACK_PORT_MAPPING_PUBLIC_HOST?.trim();
  if (envHost) {
    try {
      return normalizePlatformIngressHost(envHost);
    } catch {
      // Fall through to URL extraction.
    }
  }
  for (const urlRaw of [env.PLATFORM_PUBLIC_BASE_URL, env.NEXT_PUBLIC_API_BASE_URL]) {
    if (!urlRaw?.trim()) continue;
    try {
      const parsed = new URL(urlRaw.trim());
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      if (host) {
        return normalizePlatformIngressHost(host);
      }
    } catch {
      // Try next candidate.
    }
  }
  const caddyHost = env.CADDY_PUBLIC_HOST?.trim();
  if (caddyHost) {
    try {
      return normalizePlatformIngressHost(caddyHost);
    } catch {
      // Fallback to localhost.
    }
  }
  return 'localhost';
}

export function sanitizeExtraMappedPorts(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new BadRequestException('extraMappedPorts 必须是整数端口数组。');
  }
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const entry of raw) {
    const port = typeof entry === 'number' ? entry : Number(entry);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BadRequestException(`额外映射端口 ${String(entry)} 无效，必须为 1-65535 的整数。`);
    }
    if (ALWAYS_FORBIDDEN_TARGET_PORTS.has(port)) {
      throw new BadRequestException(`禁止映射宿主机管理端口（${port}）。`);
    }
    if (!seen.has(port)) {
      seen.add(port);
      unique.push(port);
    }
  }
  if (unique.length > MAX_CUSTOM_EXTRA_PORTS_PER_VM) {
    throw new BadRequestException(`单个实例最多允许指定 ${MAX_CUSTOM_EXTRA_PORTS_PER_VM} 个额外映射端口。`);
  }
  return unique;
}

function toAccessEntry(row: {
  id: string;
  resourceType: string;
  resourceId: string;
  nodeKey: string | null;
  label: string;
  protocol: string;
  publicHost: string;
  publicPort: number;
  targetPort: number;
}): PlatformAccessEntry {
  return {
    id: row.id,
    resourceType: row.resourceType as PlatformPortMappingResourceType,
    resourceId: row.resourceId,
    nodeKey: row.nodeKey ?? null,
    label: row.label,
    protocol: row.protocol,
    publicHost: row.publicHost,
    publicPort: row.publicPort,
    targetPort: row.targetPort,
    accessAddress: `${row.publicHost}:${row.publicPort}`,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'P2002',
  );
}

function isWindowsCredentialsOrImage(input: {
  username?: string | null;
  imageDisplayName?: string | null;
  osType?: string | null;
}): boolean {
  if (input.username?.trim().toLowerCase() === 'administrator') return true;
  if (input.osType?.trim().toLowerCase().includes('windows')) return true;
  if (input.imageDisplayName?.trim().toLowerCase().includes('windows')) return true;
  return false;
}

@Injectable()
export class PlatformPortMappingService {
  private readonly logger = new Logger(PlatformPortMappingService.name);

  constructor(private readonly prisma: PrismaService) {}

  async resolveWorkspaceAccessConfig(
    cloudWorkspaceId: string,
    knownProviderConfig?: OpenStackProviderConfig | null,
    knownProvider?: CloudWorkspaceProvider | null,
  ): Promise<WorkspacePortMappingConfig> {
    let provider: CloudWorkspaceProvider | null = knownProvider ?? null;
    let providerConfig: OpenStackProviderConfig | null = knownProviderConfig ?? null;

    if (!providerConfig && typeof this.prisma.cloudWorkspace?.findUnique === 'function') {
      const workspace = await runInSystemCloudWorkspaceScope(async () => {
        const ws = await this.prisma.cloudWorkspace.findUnique({
          where: { id: cloudWorkspaceId },
          select: { provider: true, activeCloudAccountContextId: true },
        });
        if (!ws) return null;
        if (ws.provider !== 'openstack') {
          return { provider: ws.provider, providerConfig: null };
        }
        const ctx = ws.activeCloudAccountContextId
          ? await this.prisma.cloudAccountContext.findUnique({
              where: { id: ws.activeCloudAccountContextId },
              select: { providerConfig: true },
            })
          : await this.prisma.cloudAccountContext.findFirst({
              where: { cloudWorkspaceId, provider: 'openstack', status: 'ready' },
              orderBy: { updatedAt: 'desc' },
              select: { providerConfig: true },
            });
        const cfg =
          ctx?.providerConfig && typeof ctx.providerConfig === 'object' && !Array.isArray(ctx.providerConfig)
            ? (ctx.providerConfig as OpenStackProviderConfig)
            : null;
        return { provider: ws.provider, providerConfig: cfg };
      });
      if (workspace) {
        provider = workspace.provider;
        providerConfig = workspace.providerConfig;
      }
    }

    const targetAccessMode: OpenStackTargetAccessMode =
      (provider === null || provider === 'openstack') &&
      providerConfig?.targetAccessMode === 'platform_port_mapping'
        ? 'platform_port_mapping'
        : 'direct_fip';

    return {
      provider,
      targetAccessMode,
      publicHost: resolvePlatformPortMappingPublicHost(providerConfig),
      providerConfig,
      controlPlaneIps: collectOpenStackControlPlaneIps(providerConfig),
    };
  }

  async allocateMapping(input: AllocatePlatformPortMappingInput): Promise<PlatformAccessEntry> {
    const protocol = (input.protocol?.trim().toLowerCase() || 'tcp');
    if (protocol !== 'tcp') {
      throw new BadRequestException('平台动态端口映射当前仅支持 TCP 协议。');
    }
    const label = input.label.trim().slice(0, 80) || `TCP :${input.targetPort}`;
    const nodeKey = input.nodeKey?.trim() || null;

    const workspaceConfig =
      input.publicHost && input.controlPlaneIps
        ? null
        : await this.resolveWorkspaceAccessConfig(input.cloudWorkspaceId, input.providerConfig);
    const controlPlaneIps =
      input.controlPlaneIps ??
      (input.providerConfig
        ? collectOpenStackControlPlaneIps(input.providerConfig)
        : workspaceConfig?.controlPlaneIps ?? new Set<string>());
    const internalIps = collectPlatformInternalIps();

    const validation = validateForwardTarget(input.targetIp, input.targetPort, {
      blockedControlPlaneIps: controlPlaneIps,
      blockedInternalIps: internalIps,
    });
    if (!validation.ok) {
      throw new BadRequestException(validation.reason);
    }

    const publicHost = input.publicHost?.trim()
      ? normalizePlatformIngressHost(input.publicHost)
      : workspaceConfig?.publicHost ?? resolvePlatformPortMappingPublicHost(input.providerConfig);

    const { start, end } = resolvePortMappingPoolRange();

    const row = await runInSystemCloudWorkspaceScope(async () => {
      const findExisting = () =>
        this.prisma.platformPortMapping.findFirst({
          where: {
            cloudWorkspaceId: input.cloudWorkspaceId,
            resourceType: input.resourceType,
            resourceId: input.resourceId,
            nodeKey,
            protocol,
            targetIp: validation.targetIp,
            targetPort: validation.targetPort,
            status: 'active',
          },
        });

      const existing = await findExisting();
      if (existing) {
        if (existing.publicHost !== publicHost || existing.label !== label) {
          return this.prisma.platformPortMapping.update({
            where: { id: existing.id },
            data: { publicHost, label },
          });
        }
        return existing;
      }

      const excludedPorts = new Set<number>();
      for (let attempt = 0; attempt < MAX_PORT_ALLOCATION_RETRIES; attempt += 1) {
        const activeRows = await this.prisma.platformPortMapping.findMany({
          where: {
            status: 'active',
            publicPort: { gte: start, lte: end },
          },
          select: { publicPort: true },
        });
        for (const r of activeRows) {
          excludedPorts.add(r.publicPort);
        }

        let candidatePort: number | null = null;
        for (let port = start; port <= end; port += 1) {
          if (!excludedPorts.has(port)) {
            candidatePort = port;
            break;
          }
        }
        if (candidatePort === null) {
          throw new ConflictException(
            `平台端口映射池（${start}-${end}）已满，无法分配新端口，请销毁闲置靶机或扩大端口池范围后重试。`,
          );
        }

        try {
          return await this.prisma.platformPortMapping.create({
            data: {
              cloudWorkspaceId: input.cloudWorkspaceId,
              resourceType: input.resourceType,
              resourceId: input.resourceId,
              nodeKey,
              label,
              protocol,
              publicHost,
              publicPort: candidatePort,
              targetIp: validation.targetIp,
              targetPort: validation.targetPort,
              status: 'active',
            },
          });
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error;
          }
          excludedPorts.add(candidatePort);
          const racedExisting = await findExisting();
          if (racedExisting) {
            return racedExisting;
          }
        }
      }

      throw new ConflictException(
        `平台端口映射分配并发冲突重试超限（端口池 ${start}-${end}），请稍后重试。`,
      );
    });

    this.notifyGatewayRefresh();
    return toAccessEntry(row);
  }

  async releaseMappingsForResource(
    cloudWorkspaceId: string,
    resourceType: PlatformPortMappingResourceType | PlatformPortMappingResourceType[],
    resourceId: string,
  ): Promise<{ releasedCount: number }> {
    if (!cloudWorkspaceId || !resourceId) return { releasedCount: 0 };
    const types = Array.isArray(resourceType) ? resourceType : [resourceType];
    const result = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.updateMany({
        where: {
          cloudWorkspaceId,
          resourceType: types.length === 1 ? types[0] : { in: types },
          resourceId,
          status: 'active',
        },
        data: {
          status: 'released',
          releasedAt: new Date(),
        },
      }),
    );
    if (result.count > 0) {
      this.notifyGatewayRefresh();
    }
    return { releasedCount: result.count };
  }

  async releaseAllMappingsForResourceId(
    cloudWorkspaceId: string,
    resourceId: string,
  ): Promise<{ releasedCount: number }> {
    if (!cloudWorkspaceId || !resourceId) return { releasedCount: 0 };
    const result = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.updateMany({
        where: {
          cloudWorkspaceId,
          resourceId,
          status: 'active',
        },
        data: {
          status: 'released',
          releasedAt: new Date(),
        },
      }),
    );
    if (result.count > 0) {
      this.notifyGatewayRefresh();
    }
    return { releasedCount: result.count };
  }

  async releaseMappingById(
    cloudWorkspaceId: string,
    mappingId: string,
  ): Promise<{ released: boolean }> {
    const result = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.updateMany({
        where: {
          id: mappingId,
          cloudWorkspaceId,
          status: 'active',
        },
        data: {
          status: 'released',
          releasedAt: new Date(),
        },
      }),
    );
    if (result.count > 0) {
      this.notifyGatewayRefresh();
    }
    return { released: result.count > 0 };
  }

  async listActiveMappingsForResources(
    cloudWorkspaceId: string,
    resourceType: PlatformPortMappingResourceType | PlatformPortMappingResourceType[],
    resourceIds: string[],
  ): Promise<Map<string, PlatformAccessEntry[]>> {
    const grouped = new Map<string, PlatformAccessEntry[]>();
    const uniqueIds = [...new Set(resourceIds.map((id) => id.trim()).filter(Boolean))];
    if (!cloudWorkspaceId || uniqueIds.length === 0) return grouped;
    if (typeof this.prisma.platformPortMapping?.findMany !== 'function') return grouped;

    const types = Array.isArray(resourceType) ? resourceType : [resourceType];
    const rows = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findMany({
        where: {
          cloudWorkspaceId,
          resourceType: types.length === 1 ? types[0] : { in: types },
          resourceId: { in: uniqueIds },
          status: 'active',
        },
        orderBy: [{ createdAt: 'asc' }, { publicPort: 'asc' }],
      }),
    );

    for (const row of rows) {
      const entry = toAccessEntry(row);
      const bucket = grouped.get(row.resourceId);
      if (bucket) bucket.push(entry);
      else grouped.set(row.resourceId, [entry]);
    }
    return grouped;
  }

  async listAllActiveMappingsForGateway(): Promise<GatewayActivePortMapping[]> {
    return runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findMany({
        where: { status: 'active' },
        orderBy: [{ publicPort: 'asc' }],
        select: {
          id: true,
          cloudWorkspaceId: true,
          resourceType: true,
          resourceId: true,
          nodeKey: true,
          label: true,
          protocol: true,
          publicHost: true,
          publicPort: true,
          targetIp: true,
          targetPort: true,
        },
      }),
    );
  }

  async ensureSingleVmMappings(input: {
    cloudWorkspaceId: string;
    instanceId: string;
    hostKey: string;
    targetIp: string | null | undefined;
    username?: string | null;
    imageDisplayName?: string | null;
    extraMappedPorts?: number[] | null;
    providerConfig?: OpenStackProviderConfig | null;
  }): Promise<PlatformAccessEntry[]> {
    const targetIp = input.targetIp?.trim();
    if (!targetIp) return [];
    const cfg = await this.resolveWorkspaceAccessConfig(
      input.cloudWorkspaceId,
      input.providerConfig,
      'openstack',
    );
    if (cfg.targetAccessMode !== 'platform_port_mapping') return [];

    // Release stale active mappings for this single VM if its floating IP changed.
    await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.updateMany({
        where: {
          cloudWorkspaceId: input.cloudWorkspaceId,
          resourceType: 'single_vm',
          resourceId: input.instanceId,
          status: 'active',
          targetIp: { not: targetIp },
        },
        data: { status: 'released', releasedAt: new Date() },
      }),
    );

    const isWindows = isWindowsCredentialsOrImage({
      username: input.username,
      imageDisplayName: input.imageDisplayName,
    });
    const defaultPort = isWindows ? 3389 : 22;
    const defaultLabel = isWindows ? 'RDP' : 'SSH';

    const results: PlatformAccessEntry[] = [];
    results.push(
      await this.allocateMapping({
        cloudWorkspaceId: input.cloudWorkspaceId,
        resourceType: 'single_vm',
        resourceId: input.instanceId,
        nodeKey: input.hostKey,
        label: defaultLabel,
        protocol: 'tcp',
        targetIp,
        targetPort: defaultPort,
        publicHost: cfg.publicHost,
        providerConfig: cfg.providerConfig,
        controlPlaneIps: cfg.controlPlaneIps,
      }),
    );

    const extraPorts = (input.extraMappedPorts ?? [])
      .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535 && p !== defaultPort && !ALWAYS_FORBIDDEN_TARGET_PORTS.has(p))
      .slice(0, MAX_CUSTOM_EXTRA_PORTS_PER_VM);
    for (const port of extraPorts) {
      results.push(
        await this.allocateMapping({
          cloudWorkspaceId: input.cloudWorkspaceId,
          resourceType: 'single_vm',
          resourceId: input.instanceId,
          nodeKey: input.hostKey,
          label: `TCP :${port}`,
          protocol: 'tcp',
          targetIp,
          targetPort: port,
          publicHost: cfg.publicHost,
          providerConfig: cfg.providerConfig,
          controlPlaneIps: cfg.controlPlaneIps,
        }),
      );
    }
    return results;
  }

  async ensureSingleContainerTcpMapping(input: {
    cloudWorkspaceId: string;
    leaseId: string;
    nodeKey?: string | null;
    hostFloatingIp: string | null | undefined;
    tcpHostPort: number | null | undefined;
    containerPort: number;
    protocol?: string;
    providerConfig?: OpenStackProviderConfig | null;
  }): Promise<PlatformAccessEntry | null> {
    const targetIp = input.hostFloatingIp?.trim();
    const targetPort = input.tcpHostPort;
    if (!targetIp || !targetPort || (input.protocol && input.protocol.toLowerCase() !== 'tcp')) {
      return null;
    }
    const cfg = await this.resolveWorkspaceAccessConfig(
      input.cloudWorkspaceId,
      input.providerConfig,
      'openstack',
    );
    if (cfg.targetAccessMode !== 'platform_port_mapping') return null;

    return this.allocateMapping({
      cloudWorkspaceId: input.cloudWorkspaceId,
      resourceType: 'single_container',
      resourceId: input.leaseId,
      nodeKey: input.nodeKey ?? 'single-container',
      label: `TCP :${input.containerPort}`,
      protocol: 'tcp',
      targetIp,
      targetPort,
      publicHost: cfg.publicHost,
      providerConfig: cfg.providerConfig,
      controlPlaneIps: cfg.controlPlaneIps,
    });
  }

  async syncRangeMappings(input: {
    cloudWorkspaceId: string;
    rangeInstanceId: string;
    accessEntry?: {
      hostRole?: string | null;
      publicIp?: string | null;
      dnatEndpoints?: Array<{
        key?: string;
        externalIp?: string;
        externalPort?: number;
        internalPort?: number;
        protocol?: string;
      }>;
    } | null;
    resourceSummary?: {
      hostDetails?: Record<
        string,
        {
          name?: string;
          publicIp?: string | null;
          dnatEndpoints?: Array<{
            key?: string;
            externalIp?: string;
            externalPort?: number;
            internalPort?: number;
            protocol?: string;
          }>;
        }
      > | null;
    } | null;
    runtimeCredentials?: Record<string, { username?: string | null }> | null;
    providerConfig?: OpenStackProviderConfig | null;
  }): Promise<PlatformAccessEntry[]> {
    const cfg = await this.resolveWorkspaceAccessConfig(
      input.cloudWorkspaceId,
      input.providerConfig,
      'openstack',
    );
    if (cfg.targetAccessMode !== 'platform_port_mapping') return [];

    type DesiredTarget = {
      resourceType: 'range_dnat' | 'range_vm';
      nodeKey: string | null;
      label: string;
      protocol: 'tcp';
      targetIp: string;
      targetPort: number;
    };

    const desired: DesiredTarget[] = [];
    const dnatSeen = new Set<string>();
    const collectDnat = (
      endpoints:
        | Array<{
            key?: string;
            externalIp?: string;
            externalPort?: number;
            internalPort?: number;
            protocol?: string;
          }>
        | undefined,
      fallbackNodeKey?: string,
    ) => {
      for (const ep of endpoints ?? []) {
        const ip = ep.externalIp?.trim();
        const extPort = Number(ep.externalPort);
        const intPort = Number(ep.internalPort) || extPort;
        const proto = (ep.protocol ?? 'tcp').trim().toLowerCase();
        if (!ip || proto !== 'tcp' || !Number.isInteger(extPort) || extPort < 1 || extPort > 65535) {
          continue;
        }
        const dedupeKey = `${ip}:${extPort}`;
        if (dnatSeen.has(dedupeKey)) continue;
        dnatSeen.add(dedupeKey);
        desired.push({
          resourceType: 'range_dnat',
          nodeKey: ep.key?.trim() || fallbackNodeKey || null,
          label: `DNAT ${extPort}→${intPort}`,
          protocol: 'tcp',
          targetIp: ip,
          targetPort: extPort,
        });
      }
    };

    collectDnat(input.accessEntry?.dnatEndpoints);
    const hostDetails = input.resourceSummary?.hostDetails ?? {};
    const validVmIps = new Map<string, string>();
    for (const [hostKey, detail] of Object.entries(hostDetails)) {
      collectDnat(detail.dnatEndpoints, hostKey);
      const hostPublicIp = detail.publicIp?.trim();
      if (hostPublicIp) {
        validVmIps.set(hostKey, hostPublicIp);
        const username = input.runtimeCredentials?.[hostKey]?.username ?? null;
        const isWindows = isWindowsCredentialsOrImage({ username });
        desired.push({
          resourceType: 'range_vm',
          nodeKey: hostKey,
          label: `${detail.name?.trim() || hostKey} ${isWindows ? 'RDP' : 'SSH'}`,
          protocol: 'tcp',
          targetIp: hostPublicIp,
          targetPort: isWindows ? 3389 : 22,
        });
      }
    }

    if (validVmIps.size === 0 && dnatSeen.size === 0 && input.accessEntry?.publicIp?.trim()) {
      const hostKey = input.accessEntry.hostRole?.trim() || 'entry';
      const hostPublicIp = input.accessEntry.publicIp.trim();
      validVmIps.set(hostKey, hostPublicIp);
      const username = input.runtimeCredentials?.[hostKey]?.username ?? null;
      const isWindows = isWindowsCredentialsOrImage({ username });
      desired.push({
        resourceType: 'range_vm',
        nodeKey: hostKey,
        label: isWindows ? 'RDP' : 'SSH',
        protocol: 'tcp',
        targetIp: hostPublicIp,
        targetPort: isWindows ? 3389 : 22,
      });
    }

    const desiredKey = (t: { resourceType: string; nodeKey: string | null; targetIp: string; targetPort: number }) =>
      `${t.resourceType}|${t.nodeKey ?? ''}|${t.targetIp}|${t.targetPort}`;
    const desiredKeys = new Set(desired.map(desiredKey));

    // Release removed DNAT mappings or range_vm mappings whose host/FIP was removed or changed.
    const existing = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findMany({
        where: {
          cloudWorkspaceId: input.cloudWorkspaceId,
          resourceType: { in: ['range_dnat', 'range_vm'] },
          resourceId: input.rangeInstanceId,
          status: 'active',
        },
      }),
    );

    const staleIds: string[] = [];
    for (const row of existing) {
      if (row.resourceType === 'range_dnat') {
        if (!desiredKeys.has(desiredKey(row))) {
          staleIds.push(row.id);
        }
      } else if (row.resourceType === 'range_vm') {
        // Keep user-added custom VM ports as long as the node still has the same floating IP.
        const currentIp = row.nodeKey ? validVmIps.get(row.nodeKey) : undefined;
        if (!currentIp || currentIp !== row.targetIp) {
          staleIds.push(row.id);
        }
      }
    }
    if (staleIds.length > 0) {
      await runInSystemCloudWorkspaceScope(() =>
        this.prisma.platformPortMapping.updateMany({
          where: { id: { in: staleIds }, status: 'active' },
          data: { status: 'released', releasedAt: new Date() },
        }),
      );
      this.notifyGatewayRefresh();
    }

    const results: PlatformAccessEntry[] = [];
    for (const item of desired) {
      results.push(
        await this.allocateMapping({
          cloudWorkspaceId: input.cloudWorkspaceId,
          resourceType: item.resourceType,
          resourceId: input.rangeInstanceId,
          nodeKey: item.nodeKey,
          label: item.label,
          protocol: item.protocol,
          targetIp: item.targetIp,
          targetPort: item.targetPort,
          publicHost: cfg.publicHost,
          providerConfig: cfg.providerConfig,
          controlPlaneIps: cfg.controlPlaneIps,
        }),
      );
    }
    return results;
  }

  async listMappingsForUser(
    actor: SessionUserProfile,
    cloudWorkspaceId: string,
    query: { resourceType?: string; resourceId?: string },
  ): Promise<{ targetAccessMode: OpenStackTargetAccessMode; items: PlatformAccessEntry[] }> {
    const cfg = await this.resolveWorkspaceAccessConfig(cloudWorkspaceId);
    const resourceType = query.resourceType?.trim() as PlatformPortMappingResourceType | undefined;
    const resourceId = query.resourceId?.trim();

    if (
      resourceType &&
      !['single_vm', 'single_container', 'range_dnat', 'range_vm'].includes(resourceType)
    ) {
      throw new BadRequestException('resourceType 仅支持 single_vm、single_container、range_dnat 或 range_vm。');
    }

    const isAdmin = this.isAdminActor(actor);
    if (!isAdmin && !resourceId) {
      throw new BadRequestException('请指定 resourceId 查询对应实例的端口映射。');
    }
    if (resourceId && !isAdmin) {
      await this.assertActorOwnsResource(actor, cloudWorkspaceId, resourceType ?? 'single_vm', resourceId);
    }

    const rows = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findMany({
        where: {
          cloudWorkspaceId,
          status: 'active',
          ...(resourceType ? { resourceType } : {}),
          ...(resourceId ? { resourceId } : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { publicPort: 'asc' }],
      }),
    );

    return {
      targetAccessMode: cfg.targetAccessMode,
      items: rows.map(toAccessEntry),
    };
  }

  async createCustomVmMappingForUser(
    actor: SessionUserProfile,
    cloudWorkspaceId: string,
    input: {
      resourceType?: string;
      resourceId: string;
      nodeKey?: string;
      targetPort: number;
      label?: string;
    },
  ): Promise<PlatformAccessEntry> {
    const resourceType = (input.resourceType?.trim() || 'single_vm') as PlatformPortMappingResourceType;
    if (resourceType !== 'single_vm' && resourceType !== 'range_vm') {
      throw new BadRequestException('自定义额外端口映射仅支持 single_vm 或 range_vm 实例。');
    }
    const resourceId = input.resourceId?.trim();
    if (!resourceId) {
      throw new BadRequestException('resourceId 不能为空。');
    }
    const targetPort = Number(input.targetPort);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new BadRequestException('目标端口必须是 1-65535 之间的整数。');
    }
    if (ALWAYS_FORBIDDEN_TARGET_PORTS.has(targetPort)) {
      throw new BadRequestException(`禁止映射宿主机管理端口（${targetPort}）。`);
    }

    const cfg = await this.resolveWorkspaceAccessConfig(cloudWorkspaceId);
    if (cfg.provider !== 'openstack') {
      throw new BadRequestException('仅 OpenStack 工作空间支持平台动态端口映射。');
    }
    if (cfg.targetAccessMode !== 'platform_port_mapping') {
      throw new BadRequestException('当前 OpenStack 工作空间未启用平台动态端口映射模式。');
    }

    const instance = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.rangeInstance.findFirst({
        where: { id: resourceId, cloudWorkspaceId },
        select: {
          id: true,
          cloudProvider: true,
          instanceMode: true,
          status: true,
          ownerUserId: true,
          createdBy: true,
          accessEntry: true,
          resourceSummary: true,
          singleInstanceConfig: true,
          runtimeCredentials: true,
        },
      }),
    );

    if (!instance) {
      throw new NotFoundException('未找到对应的靶机实例。');
    }
    if (!this.isAdminActor(actor) && instance.ownerUserId !== actor.id && instance.createdBy !== actor.id) {
      throw new ForbiddenException('无权为其他用户的实例添加端口映射。');
    }
    if (instance.cloudProvider !== 'openstack') {
      throw new BadRequestException('仅 OpenStack 实例支持平台动态端口映射。');
    }
    if (instance.status !== 'running') {
      throw new BadRequestException('仅运行中（running）的实例支持添加额外端口映射。');
    }

    const accessEntry = (instance.accessEntry ?? {}) as Record<string, unknown>;
    const summary = (instance.resourceSummary ?? {}) as Record<string, unknown>;
    const singleCfg = (instance.singleInstanceConfig ?? {}) as Record<string, unknown>;
    const creds = (instance.runtimeCredentials ?? {}) as Record<string, { username?: string }>;

    let targetIp = '';
    let resolvedNodeKey = input.nodeKey?.trim() || '';
    if (resourceType === 'single_vm') {
      targetIp = typeof accessEntry.publicIp === 'string' ? accessEntry.publicIp.trim() : '';
      resolvedNodeKey =
        resolvedNodeKey ||
        (typeof singleCfg.hostKey === 'string' ? singleCfg.hostKey : '') ||
        (typeof accessEntry.hostRole === 'string' ? accessEntry.hostRole : 'single-ecs');
    } else {
      const hostDetails = (summary.hostDetails ?? {}) as Record<string, { publicIp?: string | null }>;
      if (resolvedNodeKey && hostDetails[resolvedNodeKey]?.publicIp) {
        targetIp = String(hostDetails[resolvedNodeKey].publicIp).trim();
      } else if (!resolvedNodeKey && typeof accessEntry.publicIp === 'string' && accessEntry.publicIp.trim()) {
        targetIp = accessEntry.publicIp.trim();
        resolvedNodeKey = typeof accessEntry.hostRole === 'string' ? accessEntry.hostRole : 'entry';
      }
    }

    if (!targetIp) {
      throw new BadRequestException('该实例尚未分配有效的 OpenStack 浮动 IP，无法创建端口映射。');
    }

    const isWindows = isWindowsCredentialsOrImage({
      username: creds[resolvedNodeKey]?.username,
      imageDisplayName: typeof singleCfg.imageDisplayName === 'string' ? singleCfg.imageDisplayName : null,
    });
    const defaultMgmtPort = isWindows ? 3389 : 22;

    // Enforce max 5 custom extra ports per VM instance (excluding default SSH/RDP and idempotent repeats).
    const existingActive = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findMany({
        where: {
          cloudWorkspaceId,
          resourceType,
          resourceId,
          nodeKey: resolvedNodeKey || null,
          status: 'active',
        },
        select: { id: true, targetIp: true, targetPort: true },
      }),
    );

    const alreadyMapped = existingActive.some(
      (row) => row.targetIp === targetIp && row.targetPort === targetPort,
    );
    if (!alreadyMapped && targetPort !== defaultMgmtPort) {
      const customCount = existingActive.filter((row) => row.targetPort !== defaultMgmtPort).length;
      if (customCount >= MAX_CUSTOM_EXTRA_PORTS_PER_VM) {
        throw new BadRequestException(
          `单个实例最多支持添加 ${MAX_CUSTOM_EXTRA_PORTS_PER_VM} 个自定义额外端口映射，请先删除不再使用的端口。`,
        );
      }
    }

    const label = input.label?.trim().slice(0, 80) || `TCP :${targetPort}`;
    return this.allocateMapping({
      cloudWorkspaceId,
      resourceType,
      resourceId,
      nodeKey: resolvedNodeKey || null,
      label,
      protocol: 'tcp',
      targetIp,
      targetPort,
      publicHost: cfg.publicHost,
      providerConfig: cfg.providerConfig,
      controlPlaneIps: cfg.controlPlaneIps,
    });
  }

  async deleteCustomMappingForUser(
    actor: SessionUserProfile,
    cloudWorkspaceId: string,
    mappingId: string,
  ): Promise<{ ok: true; id: string; released: boolean }> {
    const id = mappingId?.trim();
    if (!id) {
      throw new BadRequestException('mappingId 不能为空。');
    }
    const existing = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.platformPortMapping.findFirst({
        where: { id, cloudWorkspaceId, status: 'active' },
      }),
    );
    if (!existing) {
      throw new NotFoundException('未找到活跃的端口映射记录。');
    }

    if (!this.isAdminActor(actor)) {
      await this.assertActorOwnsResource(
        actor,
        cloudWorkspaceId,
        existing.resourceType as PlatformPortMappingResourceType,
        existing.resourceId,
      );
    }

    const result = await this.releaseMappingById(cloudWorkspaceId, existing.id);
    return { ok: true, id: existing.id, released: result.released };
  }

  private isAdminActor(actor: SessionUserProfile): boolean {
    return actor.role === 'admin' || actor.isPlatformManager === true;
  }

  private async assertActorOwnsResource(
    actor: SessionUserProfile,
    cloudWorkspaceId: string,
    resourceType: PlatformPortMappingResourceType,
    resourceId: string,
  ): Promise<void> {
    if (resourceType === 'single_container') {
      const lease = await runInSystemCloudWorkspaceScope(() =>
        this.prisma.containerHostLease.findFirst({
          where: {
            cloudWorkspaceId,
            OR: [{ id: resourceId }, { instanceId: resourceId }],
          },
          select: { ownerUserId: true },
        }),
      );
      if (!lease) {
        throw new NotFoundException('未找到对应的容器实例租约。');
      }
      if (lease.ownerUserId !== actor.id) {
        throw new ForbiddenException('无权操作其他用户的容器端口映射。');
      }
      return;
    }

    const instance = await runInSystemCloudWorkspaceScope(() =>
      this.prisma.rangeInstance.findFirst({
        where: { id: resourceId, cloudWorkspaceId },
        select: { ownerUserId: true, createdBy: true },
      }),
    );
    if (!instance) {
      throw new NotFoundException('未找到对应的靶机实例。');
    }
    if (instance.ownerUserId !== actor.id && instance.createdBy !== actor.id) {
      throw new ForbiddenException('无权操作其他用户的实例端口映射。');
    }
  }

  private notifyGatewayRefresh(): void {
    const refreshUrl = process.env.OPENSTACK_PORT_MAPPING_GATEWAY_REFRESH_URL?.trim();
    if (!refreshUrl) return;
    void fetch(refreshUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(500),
    }).catch((err) => {
      this.logger.debug(
        `Best-effort gateway refresh notify skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
}
